import { useMemo, useSyncExternalStore } from "react";

import { sortByName } from "@/integrations/identity/identity.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useInitiatives } from "@/integrations/initiatives/queries.ts";
import { apiErrorFor, unlessGone } from "@/lib/api/errors.ts";
import { readStored, writeStored } from "@/lib/storage.ts";

const changed = "subspace:initiative";
const fallback = new Map<string, string | null>();

function subscribe(notify: () => void) {
  function storage({ key }: StorageEvent) {
    if (key === null) fallback.clear();
    else fallback.delete(key);
    notify();
  }

  globalThis.addEventListener(changed, notify);
  globalThis.addEventListener("storage", storage);

  return () => {
    globalThis.removeEventListener(changed, notify);
    globalThis.removeEventListener("storage", storage);
  };
}

/** A work filter, never an access check. /me userId is the organisation membership's own ID. */
export function useInitiativeScope() {
  const { me } = useIdentity();
  const key = `subspace.initiative.${me.userId}`;

  const initiativeId = useSyncExternalStore(subscribe, () =>
    fallback.has(key) ? (fallback.get(key) ?? null) : readStored("local", key),
  );

  const { data, error, isPending, refetch } = useInitiatives();
  const readable = unlessGone(data, error);
  const allInitiatives = useMemo(() => sortByName(readable ?? []), [readable]);
  const selected = allInitiatives.find((item) => item.id === initiativeId);

  const initiatives = useMemo(
    () =>
      initiativeId === null
        ? allInitiatives
        : allInitiatives.filter(
            (item) =>
              item.id === initiativeId ||
              item.path.some((parent) => parent.id === initiativeId),
          ),
    [allInitiatives, initiativeId],
  );

  function selectInitiative(id: string | null) {
    if (writeStored("local", key, id)) fallback.delete(key);
    else fallback.set(key, id);
    globalThis.dispatchEvent(new Event(changed));
  }

  const unavailable = initiativeId !== null && !selected;
  const missing = unavailable ? apiErrorFor(404, null) : null;

  return {
    initiativeId,
    selected,
    allInitiatives,
    initiatives,
    selectInitiative,
    pending: isPending,
    error: readable === undefined ? error : missing,
    refreshFailed: readable !== undefined && error !== null,
    retry: refetch,
  };
}
