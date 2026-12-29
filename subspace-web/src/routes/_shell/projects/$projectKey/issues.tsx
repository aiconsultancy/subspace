import { createFileRoute } from "@tanstack/react-router";

import { projectTabSearch } from "@/lib/search-params.ts";

import { titleHead } from "@/lib/page-title.ts";
import { ProjectIssuesPage } from "@/pages/issues/ProjectIssuesPage.tsx";
import { readIssuesSearch } from "@/pages/issues/issue-search.ts";

const readSearch = projectTabSearch(readIssuesSearch);

export const Route = createFileRoute("/_shell/projects/$projectKey/issues")({
  head: () => titleHead("Issues"),
  validateSearch: readSearch,
  search: {
    middlewares: [({ search, next }) => readSearch(next(search))],
  },
  component: ProjectIssuesPage,
});
