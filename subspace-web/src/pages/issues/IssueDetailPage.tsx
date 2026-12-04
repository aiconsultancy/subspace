import { getRouteApi } from "@tanstack/react-router";

import { IssueScreen } from "./components/detail/IssueScreen.tsx";

const route = getRouteApi("/_shell/issues/$issueKey");

/** One issue or tracker. Moving to another issue starts the page afresh. */
export function IssueDetailPage() {
  const { issueKey } = route.useParams();
  const key = issueKey.trim().toUpperCase();

  return <IssueScreen key={key} issueKey={key} />;
}
