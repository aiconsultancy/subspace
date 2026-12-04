import { useCallback, useState } from "react";

/** People dismissed from "Awaiting access" on this device: a JSON array of user IDs. */
export const dismissedAccessKey = "subspace.admin.dismissedAccess";

/** Reads the stored IDs; anything unreadable counts as none. */
export function readDismissed(raw: unknown): ReadonlySet<string> {
  if (typeof raw !== "string") return new Set();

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

function load() {
  try {
    return readDismissed(globalThis.localStorage.getItem(dismissedAccessKey));
  } catch {
    return new Set<string>();
  }
}

function store(ids: ReadonlySet<string>) {
  try {
    globalThis.localStorage.setItem(
      dismissedAccessKey,
      JSON.stringify([...ids]),
    );
  } catch {
    // Storage can be blocked: the choice then lasts for this page only.
  }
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
