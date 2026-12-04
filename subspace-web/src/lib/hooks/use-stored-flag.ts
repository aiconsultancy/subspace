import { useCallback, useState } from "react";

function readFlag(key: string, fallback: boolean) {
  try {
    const value = globalThis.localStorage.getItem(key);

    if (value === "true") return true;

    if (value === "false") return false;
  } catch {
    // Storage can be blocked.
  }

  return fallback;
}

/**
 * A true/false choice kept in `localStorage` as "true" or "false". Storage
 * errors are ignored: the choice then lasts for the page only.
 */
export function useStoredFlag(key: string, fallback = false) {
  const [value, setValue] = useState(() => readFlag(key, fallback));

  const update = useCallback(
    (next: boolean) => {
      setValue(next);

      try {
        globalThis.localStorage.setItem(key, String(next));
      } catch {
        // Kept in memory only.
      }
    },
    [key],
  );

  return [value, update] as const;
}
