import { createFileRoute } from "@tanstack/react-router";

import { readTab } from "@/integrations/issues/query.ts";
import { titleHead } from "@/lib/page-title.ts";
import { MyIssuesPage } from "@/pages/issues/MyIssuesPage.tsx";

import type { MyIssuesTab } from "@/integrations/issues/query.ts";

interface MyIssuesSearch {
  /** The open tab; without one the page picks the first with issues. */
  readonly tab?: MyIssuesTab | undefined;
}

export const Route = createFileRoute("/_shell/issues/mine")({
  head: () => titleHead("My issues"),
  validateSearch: (search: Record<string, unknown>): MyIssuesSearch => ({
    tab: readTab(search["tab"]),
  }),
  component: MyIssuesPage,
});
