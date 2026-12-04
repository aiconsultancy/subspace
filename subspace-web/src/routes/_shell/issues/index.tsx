import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { readString } from "@/lib/search-params.ts";
import { IssuesPage } from "@/pages/issues/IssuesPage.tsx";

interface IssuesSearch {
  readonly project?: string | undefined;
  readonly view?: string | undefined;
}

export const Route = createFileRoute("/_shell/issues/")({
  head: () => titleHead("Issues"),
  validateSearch: (search: Record<string, unknown>): IssuesSearch => ({
    project: readString(search["project"]),
    view: readString(search["view"]),
  }),
  component: IssuesPage,
});
