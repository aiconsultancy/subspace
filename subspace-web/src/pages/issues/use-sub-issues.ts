import { useCallback, useState } from "react";

/** Shared by My issues and project issues. */
const storageKey = "subspace.issues.subIssues";

function readShown() {
  try {
    return globalThis.localStorage.getItem(storageKey) !== "hidden";
  } catch {
    return true;
  }
}

/** Whether issue lists show sub-issues, remembered as "shown" or "hidden". */
export function useSubIssues() {
  const [shown, setShown] = useState(readShown);

  const update = useCallback((next: boolean) => {
    setShown(next);

    try {
      globalThis.localStorage.setItem(storageKey, next ? "shown" : "hidden");
    } catch {
      // Storage can be blocked: the choice lasts for the page.
    }
  }, []);

  return [shown, update] as const;
}
