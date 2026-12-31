export const notificationTypes = [
  "mentioned",
  "issueCommentAdded",
  "issueStateChanged",
  "issueAssigned",
  "decisionAnswerChanged",
  "decisionCommentAdded",
  "documentCommentAdded",
  "documentRevisionAdded",
] as const;

export const notificationFromValues = ["people", "agents"] as const;
export type NotificationFrom = (typeof notificationFromValues)[number];

export const importantNotificationTypes = [
  "mentioned",
  "issueAssigned",
] as const satisfies readonly (typeof notificationTypes)[number][];

export const inboxNotice = (organisationId: string, inboxUserId: string) =>
  JSON.stringify({ organisationId, inboxUserId });
