import { getRouteApi } from "@tanstack/react-router";

import { PagePlaceholder } from "@/components/patterns/PagePlaceholder.tsx";

const route = getRouteApi("/_shell/issues/$issueKey");

export function IssueDetailPage() {
  const { issueKey } = route.useParams();

  return (
    <PagePlaceholder
      title={issueKey}
      description="An issue with its description, activity and links."
    />
  );
}
