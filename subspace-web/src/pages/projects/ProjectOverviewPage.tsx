import { getRouteApi } from "@tanstack/react-router";

import { PagePlaceholder } from "@/components/patterns/PagePlaceholder.tsx";

const route = getRouteApi("/_shell/projects/$projectKey/");

export function ProjectOverviewPage() {
  const { projectKey } = route.useParams();

  return (
    <PagePlaceholder
      title={projectKey}
      description="A project's overview, updates and documents."
    />
  );
}
