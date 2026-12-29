import { getRouteApi } from "@tanstack/react-router";

import { IssueScreen } from "./components/detail/IssueScreen.tsx";

import { readIssueReturn } from "./issue-search.ts";
import { IssueReturnSearchContext } from "./issue-return-search-context.ts";
import { useIssueOrigin, useRecordIssueReturn } from "./use-issue-return.ts";

const route = getRouteApi("/_shell/issues/$issueKey");

/** One issue or tracker. Moving to another issue starts the page afresh. */
export function IssueDetailPage() {
  const { issueKey } = route.useParams();
  const key = issueKey.trim().toUpperCase();

  const search = route.useSearch({
    select: readIssueReturn,
    structuralSharing: true,
  });

  const origin = useIssueOrigin(search);
  useRecordIssueReturn(origin);

  return (
    <IssueReturnSearchContext value={search}>
      <IssueScreen key={key} issueKey={key} />
    </IssueReturnSearchContext>
  );
}
