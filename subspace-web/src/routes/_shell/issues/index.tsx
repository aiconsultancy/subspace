import { createFileRoute } from "@tanstack/react-router";

import { readIssueLayout } from "@/lib/issue-layout.ts";
import { readIssueType } from "@/lib/issue-type.ts";
import { titleHead } from "@/lib/page-title.ts";
import { readBoolean, readString } from "@/lib/search-params.ts";
import { IssuesPage } from "@/pages/issues/IssuesPage.tsx";
import {
  maxSearchLength,
  readIssueAssignee,
  readIssuePriority,
} from "@/pages/issues/filters.ts";

import type { IssueLayout } from "@/lib/issue-layout.ts";
import type { IssueFilters } from "@/pages/issues/filters.ts";

interface IssuesSearch extends IssueFilters {
  readonly project?: string | undefined;
  readonly view?: string | undefined;
  /** List or board for this visit, without changing the saved choice. */
  readonly layout?: IssueLayout | undefined;
}

function readId(value: unknown) {
  const id = readString(value);

  return id !== undefined &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(id)
    ? id.toLowerCase()
    : undefined;
}

function readOwner(value: unknown) {
  return value === "me" || value === "none" ? value : readId(value);
}

function readIssuesSearch(search: Record<string, unknown>): IssuesSearch {
  return {
    project: readString(search["project"]),
    view: readString(search["view"]),
    type: readIssueType(search["type"]),
    hasEvidence: readBoolean(search["hasEvidence"]),
    q: readString(search["q"])?.slice(0, maxSearchLength),
    priority: readIssuePriority(search["priority"]),
    assignee: readIssueAssignee(search["assignee"]),
    owner: readOwner(search["owner"]),
    label: readId(search["label"]),
    layout: readIssueLayout(search["layout"]),
  };
}

export const Route = createFileRoute("/_shell/issues/")({
  head: () => titleHead("Issues"),
  validateSearch: readIssuesSearch,
  search: {
    middlewares: [({ search, next }) => readIssuesSearch({ ...next(search) })],
  },
  component: IssuesPage,
});
