import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { ProjectOverviewPage } from "@/pages/projects/ProjectOverviewPage.tsx";

export const Route = createFileRoute("/_shell/projects/$projectKey/")({
  head: ({ params }) => titleHead(params.projectKey),
  component: ProjectOverviewPage,
});
