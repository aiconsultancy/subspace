import { getRouteApi } from "@tanstack/react-router";

import { IssueScreen } from "./components/detail/IssueScreen.tsx";

import { useIssueOrigin } from "@/pages/issues/use-issue-return.ts";
import { useRecordListReturn } from "@/components/patterns/use-list-return.ts";

const route = getRouteApi("/_shell/issues/$issueKey");

/** One issue or tracker. Moving to another issue starts the page afresh. */
export function IssueDetailPage() {
  const { issueKey } = route.useParams();
  const key = issueKey.trim().toUpperCase();

  const origin = useIssueOrigin();
  useRecordListReturn("/_shell/issues/$issueKey", origin);

  return <IssueScreen key={key} issueKey={key} />;
}
