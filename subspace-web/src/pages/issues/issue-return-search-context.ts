import { createContext, use } from "react";

import type { IssueReturnSearch } from "./issue-search.ts";

/** Project Issues filters to carry on links to issue details. */
export const IssueReturnSearchContext = createContext<IssueReturnSearch>({});

export function useIssueReturnSearch() {
  return use(IssueReturnSearchContext);
}
