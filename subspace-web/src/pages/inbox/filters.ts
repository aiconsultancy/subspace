import { readBoolean } from "@/lib/search-params.ts";

import type {
  NotificationFilters,
  NotificationType,
} from "@/integrations/notifications/types.ts";

export const typeLabels = {
  mentioned: "Mentions",
  issueAssigned: "Assignments",
  issueCommentAdded: "Issue comments",
  issueStateChanged: "State changes",
  decisionCommentAdded: "Decision comments",
  decisionAnswerChanged: "Decision answers",
} satisfies Record<NotificationType, string>;

function isNotificationType(type: string): type is NotificationType {
  return Object.hasOwn(typeLabels, type);
}

export const notificationTypes = Object.keys(typeLabels).filter((type) =>
  isNotificationType(type),
);

export type InboxSearch = NotificationFilters & { readonly view?: "all" };

export function readInboxSearch(search: Record<string, unknown>): InboxSearch {
  const { from, types, view, important } = search;
  const rawTypes = typeof types === "string" ? types.split(",") : [];
  const selected = notificationTypes.filter((type) => rawTypes.includes(type));

  return {
    ...(view === "all" && { view }),
    ...((from === "people" || from === "agents") && { from }),
    ...(readBoolean(important) === true && { important: true }),
    ...(selected.length > 0 && { types: selected }),
  };
}
