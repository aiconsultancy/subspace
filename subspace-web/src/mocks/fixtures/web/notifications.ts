/** What reached Ada's inbox from the Customer portal. */
import { decisionId } from "@/mocks/fixtures/decision-seeds.ts";
import { documentCommentId } from "@/mocks/fixtures/document-comments.ts";
import { issueIdOf } from "@/mocks/fixtures/issues.ts";
import { notification } from "@/mocks/fixtures/notification-seeds.ts";

import { webDocumentIds, webId } from "./ids.ts";

export const webNotifications = [
  notification(21, {
    type: "issueCommentAdded",
    title: "New comment on WEB-3",
    body: "Perseus: two sign-offs and one question are left before customers can change plan.",
    by: "perseus",
    at: "2026-12-03T15:32:00Z",
    issueId: issueIdOf("WEB-3"),
    commentId: webId("comment", 7),
  }),
  notification(22, {
    type: "mentioned",
    title: "You were mentioned in D-00023-WEB",
    body: "Perseus: yours is the last of three approvals for the release plan.",
    by: "perseus",
    at: "2026-12-03T14:16:00Z",
    decisionId: decisionId(323),
    commentId: webId("decisionComment", 8),
  }),
  notification(23, {
    type: "decisionCommentAdded",
    title: "New comment on D-00023-WEB",
    body: "Jane Adeyemi signed off the release plan.",
    by: "jane",
    at: "2026-12-03T14:13:00Z",
    decisionId: decisionId(323),
    commentId: webId("decisionComment", 7),
  }),
  notification(24, {
    type: "issueStateChanged",
    title: "WEB-4 moved to In review",
    body: "Lynx added evidence and opened marsh/portal#23.",
    by: "lynx",
    at: "2026-12-03T12:38:00Z",
    issueId: issueIdOf("WEB-4"),
  }),
  notification(25, {
    type: "issueCommentAdded",
    title: "New comment on WEB-2",
    body: "Joe Santos: Larkfield Studio found their June invoice in ten seconds.",
    by: "joe",
    at: "2026-11-20T15:02:00Z",
    issueId: issueIdOf("WEB-2"),
    commentId: webId("comment", 21),
    isRead: true,
  }),
  notification(26, {
    type: "documentCommentAdded",
    title: "Customer portal brief",
    body: "Jane Adeyemi commented on a document you follow.",
    by: "jane",
    at: "2026-12-03T10:15:00Z",
    documentId: webDocumentIds.brief,
    commentId: documentCommentId(8),
  }),
  notification(27, {
    type: "documentRevisionAdded",
    title: "Customer portal brief",
    body: "Joe Santos saved a new version of a document you follow.",
    by: "joe",
    at: "2026-11-02T10:00:00Z",
    documentId: webDocumentIds.brief,
    isRead: true,
  }),
] as const;
