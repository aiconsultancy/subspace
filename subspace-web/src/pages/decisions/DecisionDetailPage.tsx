import { getRouteApi } from "@tanstack/react-router";

import { PagePlaceholder } from "@/components/patterns/PagePlaceholder.tsx";

const route = getRouteApi("/_shell/decisions/$decisionId");

export function DecisionDetailPage() {
  const { decisionId } = route.useParams();

  return (
    <PagePlaceholder
      title={decisionId}
      description="A decision with its choices and history."
    />
  );
}
