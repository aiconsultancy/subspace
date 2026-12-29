import { useEffect, useState } from "react";

import {
  issueLayoutKey,
  storeIssueLayout,
  storedIssueLayout,
} from "@/lib/issue-layout.ts";

import type { IssueLayout } from "@/lib/issue-layout.ts";

/**
 * List or board on the project issues page. A `layout` in the address wins
 * for that visit and is not saved; otherwise the browser's saved choice,
 * or the list. Choosing a layout saves it and drops the address's own.
 */
export function useIssueLayout(
  override: IssueLayout | undefined,
  clearOverride: () => void,
) {
  const [saved, setSaved] = useState(storedIssueLayout);

  useEffect(() => {
    function followLayout({ key }: StorageEvent) {
      if (key === issueLayoutKey || key === null) setSaved(storedIssueLayout());
    }

    globalThis.addEventListener("storage", followLayout);

    return () => {
      globalThis.removeEventListener("storage", followLayout);
    };
  }, []);

  return {
    layout: override ?? saved,
    choose: (next: IssueLayout) => {
      setSaved(next);
      storeIssueLayout(next);

      if (override !== undefined) clearOverride();
    },
  };
}
