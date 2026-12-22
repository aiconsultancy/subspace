import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { IssuesPage } from "@/pages/issues/IssuesPage.tsx";
import { readIssuesSearch } from "@/pages/issues/issue-search.ts";

export const Route = createFileRoute("/_shell/issues/")({
  head: () => titleHead("Issues"),
  validateSearch: readIssuesSearch,
  search: {
    middlewares: [({ search, next }) => readIssuesSearch({ ...next(search) })],
  },
  component: IssuesPage,
});
