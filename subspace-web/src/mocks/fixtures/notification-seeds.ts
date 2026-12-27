/** What a sample notification holds, and the helper that builds one. */
import { people } from "./people.ts";

import type { NotificationItem } from "@/integrations/notifications/types.ts";
import type { PersonKey } from "./issues.ts";

function entityType(
  decision: string | null,
  comment: string | null,
): NotificationItem["relatedEntityType"] {
  if (decision) return comment ? "DecisionComment" : "Decision";

  return comment ? "IssueComment" : "Issue";
}

function actionUrl(
  issue: string | null,
  decision: string | null,
  comment: string | null,
) {
  if (decision)
    return `/api/v1/decisions/${decision}${comment ? `/comments/${comment}` : ""}`;

  return comment
    ? `/api/v1/issue-comments/${comment}/location`
    : `/api/v1/issues/${String(issue)}`;
}

/** A notification about an issue, or about a decision when it names one. */
export function notification(
  index: number,
  {
    by,
    at,
    ...data
  }: Partial<NotificationItem> &
    Pick<NotificationItem, "type" | "title" | "body"> & {
      readonly by: PersonKey;
      readonly at: string;
    },
): NotificationItem {
  const id = `00000000-0000-4000-8000-0000000092${String(index).padStart(2, "0")}`;
  const decision = data.decisionId ?? null;
  const issue = decision === null ? (data.issueId ?? null) : null;
  const comment = data.commentId ?? null;

  return {
    id,
    isRead: false,
    createdAt: at,
    relatedEntityType: entityType(decision, comment),
    relatedEntityId: comment ?? decision ?? issue ?? id,
    actionUrl: actionUrl(issue, decision, comment),
    actorUserId: people[by].id,
    actorKind: people[by].kind,
    changeId: id,
    ...data,
    issueId: issue,
    decisionId: decision,
    documentId: null,
    commentId: comment,
  };
}
