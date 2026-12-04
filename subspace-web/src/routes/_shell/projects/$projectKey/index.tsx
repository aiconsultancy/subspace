import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { projectTitle } from "@/pages/projects/tab-titles.ts";
import { ProjectOverviewPage } from "@/pages/projects/ProjectOverviewPage.tsx";

export const Route = createFileRoute("/_shell/projects/$projectKey/")({
  loader: ({ context, params }) => ({
    title: projectTitle(context.queryClient, params.projectKey),
  }),
  head: ({ loaderData, params }) =>
    titleHead(loaderData?.title ?? params.projectKey.trim().toUpperCase()),
  component: ProjectOverviewPage,
});
