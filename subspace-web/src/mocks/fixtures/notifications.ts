/** The inbox. The handler lists it newest first. */
import { decisionId } from "./decision-seeds.ts";
import { commentId } from "./issues-conversation.ts";
import { issueIdOf } from "./issues.ts";
import { notification } from "./notification-seeds.ts";
import { webNotifications } from "./web/notifications.ts";

export const decisionThreadId = "00000000-0000-4000-8000-000000009101";
export const decisionReplyId = "00000000-0000-4000-8000-000000009102";
export const linkedDecision = decisionId(42);

const stream = issueIdOf("PLAT-31");

export const notificationSeeds = [
  notification(1, {
    type: "mentioned",
    title: "You were mentioned in PLAT-31",
    body: "Rui Barros asked you how the stream should sign in.",
    by: "rui",
    at: "2026-12-02T11:10:00Z",
    issueId: stream,
    commentId: commentId(1),
  }),
  notification(2, {
    type: "decisionCommentAdded",
    title: "New reply on D-00042-PLAT",
    body: "Rui Barros answered your question about tokens that change.",
    by: "rui",
    at: "2026-12-02T11:05:00Z",
    decisionId: linkedDecision,
    commentId: decisionReplyId,
  }),
  notification(3, {
    type: "issueAssigned",
    title: "PLAT-4 was assigned to you",
    body: "Rui Barros assigned the issue to you.",
    by: "rui",
    at: "2026-12-01T10:56:00Z",
    issueId: issueIdOf("PLAT-4"),
  }),
  notification(4, {
    type: "issueCommentAdded",
    title: "Progress on PLAT-31",
    body: "Perseus commented on the update stream.",
    by: "perseus",
    at: "2026-11-29T15:42:00Z",
    issueId: stream,
    commentId: commentId(3),
  }),
  notification(5, {
    type: "issueStateChanged",
    title: "PLAT-31 moved to In progress",
    body: "Perseus started work on the update stream.",
    by: "perseus",
    at: "2026-11-25T08:15:00Z",
    issueId: stream,
  }),
  notification(6, {
    type: "decisionAnswerChanged",
    title: "Answer updated on D-00016-WEB",
    body: "Joe Santos changed a decision answer.",
    by: "joe",
    at: "2026-11-06T09:20:00Z",
    decisionId: decisionId(316),
    isRead: true,
  }),
  notification(7, {
    type: "issueAssigned",
    title: "MOB-3 was assigned to you",
    body: "Rui Barros assigned the issue to you.",
    by: "rui",
    at: "2026-11-23T09:20:00Z",
    issueId: issueIdOf("MOB-3"),
  }),
  ...webNotifications,
] as const;
