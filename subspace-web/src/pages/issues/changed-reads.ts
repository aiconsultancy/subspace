import { issueKeys } from "@/integrations/issues/keys.ts";
import { changedPart } from "@/integrations/live/issue-actions.ts";

import type {
  IssueDetail,
  IssueRelation,
  IssueSummary,
} from "@/integrations/issues/types.ts";
import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import type { Page } from "@/lib/api/pages.ts";
import type { IssueChange } from "@/lib/live/live-updates.ts";

/** The reads that each part of an issue can change, beside the issue itself. */
const partReads = {
  // The files of a comment are sent before it, with no event of their own.
  comment: [
    issueKeys.threads,
    issueKeys.activity,
    issueKeys.attachments,
    issueKeys.images,
  ],
  // Its design proposals follow the decision's own event.
  decision: [issueKeys.activity],
  todo: [issueKeys.activity],
};

/** Where the rows of other issues are, past the first page in the issue itself. */
const rowReads = [issueKeys.children, issueKeys.relations];

/** The issues that have a row or a link on the issue's page, on any page of rows. */
export function shownIssues(client: QueryClient, issue: IssueDetail) {
  const { identifier, parent, children, relations } = issue;

  const later = client.getQueryData<InfiniteData<Page<IssueRelation>>>(
    issueKeys.relationsAfter(identifier, relations.nextCursor ?? ""),
  );

  return [
    ...(parent ? [parent] : []),
    ...(children?.items ?? []),
    ...(client.getQueryData<readonly IssueSummary[]>(
      issueKeys.children(identifier),
    ) ?? []),
    ...relations.items,
    ...(later?.pages.flatMap(({ items }) => items) ?? []),
  ];
}

/**
 * What the page of `issue` reads again after a change: "all" of it, nothing,
 * or the issue itself and the reads under these keys.
 */
export function changedReads(
  client: QueryClient,
  change: IssueChange,
  issue: IssueDetail,
) {
  const part = changedPart(change.action);

  if (change.issueId === issue.id || change.identifier === issue.identifier)
    return part === "issue" ? "all" : partReads[part];

  // No row shows another issue's comments, decisions or to-dos.
  if (part !== "issue") return null;

  // A move changes the identifier, so a row is known by its ID.
  return change.parentIdentifier === issue.identifier ||
    shownIssues(client, issue).some(
      ({ id, identifier }) =>
        id === change.issueId || identifier === change.parentIdentifier,
    )
    ? rowReads
    : null;
}
