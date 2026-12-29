/** What a sample notification holds, and the helper that builds one. */
import { people } from "./people.ts";

import type { NotificationItem } from "@/integrations/notifications/types.ts";
import type { PersonKey } from "./issues.ts";

function recordType({ documentId, decisionId }: Partial<NotificationItem>) {
  if (documentId) return "Document";

  return decisionId ? "Decision" : "Issue";
}

function actionUrl(
  type: ReturnType<typeof recordType>,
  id: string,
  comment: string | null,
) {
  if (type === "Issue" && comment)
    return `/api/v1/issue-comments/${comment}/location`;

  return `/api/v1/${type.toLowerCase()}s/${id}${comment ? `/comments/${comment}` : ""}`;
}

/** A notification about an issue, or about the document or decision that it names. */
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
  const { documentId = null, decisionId = null, issueId = null } = data;
  const comment = data.commentId ?? null;
  const type = recordType(data);
  const record = documentId ?? decisionId ?? issueId ?? id;

  return {
    id,
    isRead: false,
    createdAt: at,
    relatedEntityType: comment ? (`${type}Comment` as const) : type,
    relatedEntityId: comment ?? record,
    actionUrl: actionUrl(type, record, comment),
    actorUserId: people[by].id,
    actorKind: people[by].kind,
    changeId: id,
    ...data,
    issueId,
    decisionId,
    documentId,
    commentId: comment,
  };
}
