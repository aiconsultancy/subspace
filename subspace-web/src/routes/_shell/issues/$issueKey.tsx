import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { readIssueReturn } from "@/pages/issues/issue-search.ts";
import { IssueDetailPage } from "@/pages/issues/IssueDetailPage.tsx";

export const Route = createFileRoute("/_shell/issues/$issueKey")({
  head: ({ params }) => titleHead(params.issueKey.trim().toUpperCase()),
  validateSearch: readIssueReturn,
  component: IssueDetailPage,
});
