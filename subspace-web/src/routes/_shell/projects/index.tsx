import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { readString } from "@/lib/search-params.ts";
import { projectsTitle } from "@/pages/projects/tab-titles.ts";
import { ProjectsPage } from "@/pages/projects/ProjectsPage.tsx";

interface ProjectsSearch {
  readonly initiative?: string | undefined;
}

export const Route = createFileRoute("/_shell/projects/")({
  validateSearch: (search: Record<string, unknown>): ProjectsSearch => ({
    initiative: readString(search["initiative"]),
  }),
  loaderDeps: ({ search }) => ({ initiative: search.initiative }),
  loader: ({ context, deps }) => ({
    title: projectsTitle(context.queryClient, deps.initiative),
  }),
  head: ({ loaderData }) => titleHead(loaderData?.title ?? "Projects"),
  component: ProjectsPage,
});
