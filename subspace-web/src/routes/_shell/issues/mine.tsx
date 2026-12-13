import { createFileRoute } from "@tanstack/react-router";

import { readTab } from "@/pages/issues/my-issues-tabs.ts";
import { readString } from "@/lib/search-params.ts";
import { titleHead } from "@/lib/page-title.ts";
import { MyIssuesPage } from "@/pages/issues/MyIssuesPage.tsx";

import type { MyIssuesTab } from "@/pages/issues/my-issues-tabs.ts";

interface MyIssuesSearch {
  /** The open tab; without one the page picks the first with issues. */
  readonly tab?: MyIssuesTab | undefined;
  readonly project?: string | undefined;
}

export const Route = createFileRoute("/_shell/issues/mine")({
  head: () => titleHead("My issues"),
  validateSearch: (search: Record<string, unknown>): MyIssuesSearch => ({
    tab: readTab(search["tab"]),
    project: readString(search["project"]),
  }),
  component: MyIssuesPage,
});
