import { useCallback, useState } from "react";

import { readStored, writeStored } from "@/lib/storage.ts";

function readFlag(key: string, fallback: boolean) {
  const value = readStored("local", key);

  if (value === "true") return true;

  if (value === "false") return false;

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
      writeStored("local", key, String(next));
    },
    [key],
  );

  return [value, update] as const;
}
