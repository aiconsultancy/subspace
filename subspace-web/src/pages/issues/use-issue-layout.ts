import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";

import { storeIssueLayout, storedIssueLayout } from "@/lib/issue-layout.ts";

import type { IssueLayout } from "@/lib/issue-layout.ts";

const route = getRouteApi("/_shell/issues/");

/**
 * List or board on the project issues page. A `layout` in the address wins
 * for that visit and is not saved; otherwise the browser's saved choice,
 * or the list. Choosing a layout saves it and drops the address's own.
 */
export function useIssueLayout(override: IssueLayout | undefined) {
  const navigate = route.useNavigate();
  const [saved, setSaved] = useState(storedIssueLayout);

  return {
    layout: override ?? saved,
    choose: (next: IssueLayout) => {
      setSaved(next);
      storeIssueLayout(next);

      if (override !== undefined)
        void navigate({
          search: (previous) => ({ ...previous, layout: undefined }),
          replace: true,
        });
    },
  };
}
