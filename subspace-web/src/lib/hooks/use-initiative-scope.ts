import { useSearch } from "@tanstack/react-router";
import { useEffect, useMemo, useSyncExternalStore } from "react";

import { sortByName } from "@/integrations/identity/identity.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useInitiatives } from "@/integrations/initiatives/queries.ts";
import { unlessGone } from "@/lib/api/errors.ts";
import { readStored, writeStored } from "@/lib/storage.ts";

const changed = "subspace:initiative";
const all = "all";
const fallback = new Map<string, string>();

const storedScope = (key: string) =>
  fallback.get(key) ?? readStored("local", key);

function saveScope(key: string, value: string) {
  if (writeStored("local", key, value)) fallback.delete(key);
  else fallback.set(key, value);
  globalThis.dispatchEvent(new Event(changed));
}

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

  const saved = useSyncExternalStore(subscribe, () => storedScope(key));

  const legacy = useSearch({
    from: "/_shell/channels",
    shouldThrow: false,
    select: (search) => search.initiative,
  });

  const requested = (saved === all ? null : (saved ?? legacy)) ?? null;

  const { data, error, isPending, refetch } = useInitiatives({
    includeArchived: true,
  });

  const readable = unlessGone(data, error);

  const allInitiatives = useMemo(
    () =>
      sortByName(
        (readable ?? []).filter(
          (item) => !item.archived && !item.ancestorArchived,
        ),
      ),
    [readable],
  );

  const selected = allInitiatives.find((item) => item.id === requested);

  const unavailable = requested !== null && readable !== undefined && !selected;
  const initiativeId = unavailable ? null : requested;

  useEffect(() => {
    if (
      unavailable &&
      error === null &&
      saved !== null &&
      storedScope(key) === saved
    )
      saveScope(key, all);
  }, [error, key, saved, unavailable]);

  const initiatives = useMemo(
    () =>
      initiativeId === null
        ? (readable ?? [])
        : (readable ?? []).filter(
            (item) =>
              item.id === initiativeId ||
              item.path.some((parent) => parent.id === initiativeId),
          ),
    [readable, initiativeId],
  );

  return {
    initiativeId,
    selected,
    allInitiatives,
    readableInitiatives: readable,
    initiatives,
    selectInitiative: (id: string | null) => {
      saveScope(key, id ?? all);
    },
    pending: isPending,
    error: readable === undefined ? error : null,
    refreshFailed: readable !== undefined && error !== null,
    retry: refetch,
  };
}
