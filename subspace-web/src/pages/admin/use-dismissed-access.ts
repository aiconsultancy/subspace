import { useCallback, useState } from "react";

import { readStored, writeStored } from "@/lib/storage.ts";

/** People dismissed from "Awaiting access" on this device: a JSON array of user IDs. */
const dismissedAccessKey = "subspace.admin.dismissedAccess";

/** The stored IDs; anything unreadable counts as none. */
function load(): ReadonlySet<string> {
  const raw = readStored("local", dismissedAccessKey);

  if (raw === null) return new Set();

  try {
    const value: unknown = JSON.parse(raw);

    return new Set(
      Array.isArray(value)
        ? value.filter((id): id is string => typeof id === "string")
        : [],
    );
  } catch {
    return new Set();
  }
}

/** Storage can be blocked: the choice then lasts for this page only. */
function store(ids: ReadonlySet<string>) {
  writeStored("local", dismissedAccessKey, JSON.stringify([...ids]));
}

/**
 * People hidden from "Awaiting access" on this device. Hiding changes
 * nobody's access; the API has no dismiss action.
 */
export function useDismissedAccess() {
  const [dismissed, setDismissed] = useState(load);

  const dismiss = useCallback((id: string) => {
    setDismissed((current) => {
      const next = new Set([...current, id]);

      store(next);

      return next;
    });
  }, []);

  const handleShowAgain = useCallback(() => {
    const none = new Set<string>();

    store(none);
    setDismissed(none);
  }, []);

  return { dismissed, dismiss, handleShowAgain };
}
