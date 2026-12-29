import { createContext, use } from "react";

import type { IssuesSearch } from "./issue-search.ts";

/** Project Issues filters to carry on links to issue details. */
export const IssueReturnSearchContext = createContext<IssuesSearch>({});

export function useIssueReturnSearch() {
  return use(IssueReturnSearchContext);
}
