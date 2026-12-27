import { decisionId } from "./decisions.ts";
import { commentId } from "./issues-conversation.ts";
import { issueIdOf } from "./issues.ts";
import { people } from "./people.ts";

import type { NotificationItem } from "@/integrations/notifications/types.ts";

export const decisionThreadId = "00000000-0000-4000-8000-000000009101";
export const decisionReplyId = "00000000-0000-4000-8000-000000009102";
export const linkedDecision = decisionId(42);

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

function item(
  index: number,
  data: Partial<NotificationItem>,
): NotificationItem {
  const id = `00000000-0000-4000-8000-0000000092${String(index).padStart(2, "0")}`;

  const issueId = data.decisionId
    ? null
    : (data.issueId ?? issueIdOf("PLAT-31"));

  const decision = data.decisionId ?? null;
  const comment = data.commentId ?? null;

  return {
    id,
    type: "issueCommentAdded",
    title: "New comment on PLAT-31",
    body: "A person commented on an issue you follow.",
    isRead: false,
    createdAt: `2026-12-01T10:${String(59 - index)}:00Z`,
    relatedEntityType: entityType(decision, comment),
    relatedEntityId: comment ?? decision ?? issueId ?? id,
    actionUrl: actionUrl(issueId, decision, comment),
    issueId,
    decisionId: decision,
    documentId: null,
    commentId: comment,
    actorUserId: people.ada.id,
    actorKind: "human",
    changeId: id,
    ...data,
  };
}

export const notificationSeeds = [
  item(1, {
    type: "mentioned",
    title: "You were mentioned in PLAT-31",
    body: "Ada Kim mentioned you in a comment.",
    commentId: commentId(4),
  }),
  item(2, {
    type: "decisionCommentAdded",
    title: "New reply on D-00042-PLAT",
    body: "A person replied in a decision discussion you follow.",
    decisionId: linkedDecision,
    commentId: decisionReplyId,
  }),
  item(3, {
    type: "issueAssigned",
    title: "PLAT-12 was assigned to you",
    body: "Ada Kim assigned the issue to you.",
    issueId: issueIdOf("PLAT-12"),
  }),
  item(4, {
    title: "Progress on PLAT-31",
    body: "Perseus commented on the update stream.",
    actorUserId: people.perseus.id,
    actorKind: "agent",
    commentId: commentId(3),
  }),
  item(5, {
    type: "issueStateChanged",
    title: "PLAT-31 moved to In progress",
    body: "Perseus changed the issue state.",
    actorUserId: people.perseus.id,
    actorKind: "agent",
  }),
  item(6, {
    type: "decisionAnswerChanged",
    title: "Answer updated on D-00042-PLAT",
    body: "A person changed a decision answer.",
    decisionId: linkedDecision,
    isRead: true,
  }),
  item(7, {
    type: "issueAssigned",
    title: "MOB-7 was assigned to you",
    body: "Ada Kim assigned the issue to you.",
    issueId: issueIdOf("MOB-7"),
  }),
] as const;
