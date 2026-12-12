import { createFileRoute } from "@tanstack/react-router";

import { readIssueLayout } from "@/lib/issue-layout.ts";
import { readIssueType } from "@/lib/issue-type.ts";
import { titleHead } from "@/lib/page-title.ts";
import { readBoolean, readString } from "@/lib/search-params.ts";
import { IssuesPage } from "@/pages/issues/IssuesPage.tsx";

import type { IssueType } from "@/integrations/issues/types.ts";
import type { IssueLayout } from "@/lib/issue-layout.ts";

interface IssuesSearch {
  readonly project?: string | undefined;
  readonly view?: string | undefined;
  readonly type?: IssueType | undefined;
  readonly hasEvidence?: boolean | undefined;
  /** List or board for this visit, without changing the saved choice. */
  readonly layout?: IssueLayout | undefined;
}

export const Route = createFileRoute("/_shell/issues/")({
  head: () => titleHead("Issues"),
  validateSearch: (search: Record<string, unknown>): IssuesSearch => ({
    project: readString(search["project"]),
    view: readString(search["view"]),
    type: readIssueType(search["type"]),
    hasEvidence: readBoolean(search["hasEvidence"]),
    layout: readIssueLayout(search["layout"]),
  }),
  component: IssuesPage,
});
