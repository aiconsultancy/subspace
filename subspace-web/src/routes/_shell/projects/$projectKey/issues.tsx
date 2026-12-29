import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { ProjectIssuesPage } from "@/pages/issues/ProjectIssuesPage.tsx";
import { readIssuesSearch } from "@/pages/issues/issue-search.ts";

export const Route = createFileRoute("/_shell/projects/$projectKey/issues")({
  head: () => titleHead("Issues"),
  validateSearch: readIssuesSearch,
  search: {
    middlewares: [({ search, next }) => readIssuesSearch(next(search))],
  },
  component: ProjectIssuesPage,
});
