import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { InitiativeOverview } from "@/pages/projects/InitiativeOverview.tsx";
import { projectsTitle } from "@/pages/projects/tab-titles.ts";

export const Route = createFileRoute("/_shell/initiatives/$id")({
  loader: ({ context, params }) => ({
    title: projectsTitle(context.queryClient, params.id),
  }),
  head: ({ loaderData }) => titleHead(loaderData?.title ?? "Initiatives"),
  component: InitiativeOverview,
});
