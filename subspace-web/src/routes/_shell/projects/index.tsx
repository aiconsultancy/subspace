import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { readString } from "@/lib/search-params.ts";
import { ProjectsPage } from "@/pages/projects/ProjectsPage.tsx";

interface ProjectsSearch {
  readonly initiative?: string | undefined;
}

export const Route = createFileRoute("/_shell/projects/")({
  head: () => titleHead("Projects"),
  validateSearch: (search: Record<string, unknown>): ProjectsSearch => ({
    initiative: readString(search["initiative"]),
  }),
  component: ProjectsPage,
});
