import { issueKeys } from "@/integrations/issues/keys.ts";
import { changedPart } from "@/integrations/live/issue-actions.ts";

import type {
  IssueDetail,
  IssueRelation,
} from "@/integrations/issues/types.ts";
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

/** The issues that have a row or a link on the issue's page. */
function shownKeys(issue: IssueDetail, relations: readonly IssueRelation[]) {
  return new Set([
    ...(issue.parent ? [issue.parent.identifier] : []),
    ...(issue.children?.items.map((child) => child.identifier) ?? []),
    ...relations.map((relation) => relation.identifier),
  ]);
}

/**
 * What the page of `issue` reads again after a change: "all" of it, nothing,
 * or the issue itself and the reads under these keys.
 */
export function changedReads(
  change: IssueChange,
  issue: IssueDetail,
  relations: readonly IssueRelation[],
) {
  const part = changedPart(change.action);

  // The event of a move already names the new identifier.
  if (change.issueId === issue.id || change.identifier === issue.identifier)
    return part === "issue" ? "all" : partReads[part];

  // No row shows another issue's comments, decisions or to-dos.
  if (part !== "issue") return null;

  const shown = shownKeys(issue, relations);
  const parent = change.parentIdentifier;

  return shown.has(change.identifier) ||
    (parent !== null && (parent === issue.identifier || shown.has(parent)))
    ? rowReads
    : null;
}
