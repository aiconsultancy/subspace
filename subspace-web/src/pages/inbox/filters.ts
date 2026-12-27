import { readBoolean } from "@/lib/search-params.ts";

import type {
  NotificationFilters,
  NotificationType,
  UnreadGroups,
} from "@/integrations/notifications/types.ts";

export const filterLabels = {
  all: "All",
  unread: "Unread",
  agents: "Agents",
  people: "People",
  important: "Important",
};

export const typeLabels = {
  mentioned: "Mentions",
  issueAssigned: "Assignments",
  issueCommentAdded: "Issue comments",
  issueStateChanged: "State changes",
  decisionCommentAdded: "Decision comments",
  decisionAnswerChanged: "Decision answers",
  documentCommentAdded: "Document comments",
  documentRevisionAdded: "Document revisions",
} satisfies Record<NotificationType, string>;

// Shared links can group several notification types under one name.
const sharedGroup: Record<NotificationType, string> = {
  mentioned: "mentions",
  issueAssigned: "mentions",
  issueCommentAdded: "comments",
  issueStateChanged: "states",
  decisionCommentAdded: "decisions",
  decisionAnswerChanged: "decisions",
  documentCommentAdded: "documents",
  documentRevisionAdded: "documents",
};

function isNotificationType(type: string): type is NotificationType {
  return Object.hasOwn(typeLabels, type);
}

export const notificationTypes = Object.keys(typeLabels).filter((type) =>
  isNotificationType(type),
);

export type InboxSearch = NotificationFilters & { readonly view?: "all" };

function importantKey(userId: string) {
  return `subspace.inbox.important.${userId}`;
}

export function rememberImportant(userId: string, value: boolean) {
  try {
    globalThis.localStorage.setItem(importantKey(userId), String(value));
  } catch {
    // The URL still works when storage is disabled.
  }
}

function remembered(userId: string) {
  try {
    return readBoolean(globalThis.localStorage.getItem(importantKey(userId)));
  } catch {
    return false;
  }
}

export function readInboxSearch(
  search: Record<string, unknown>,
  userId: string,
): InboxSearch {
  const { from, types, view, important } = search;
  const override = readBoolean(important);

  const requested = new Set(
    typeof types === "string"
      ? types.split(",").map((part) => part.trim())
      : [],
  );

  const selected = notificationTypes.filter(
    (type) => requested.has(type) || requested.has(sharedGroup[type]),
  );

  return {
    ...(view === "all" && { view }),
    ...((from === "people" || from === "agents") && { from }),
    ...(override === undefined
      ? remembered(userId) && { important: true }
      : { important: override }),
    ...(selected.length > 0 && { types: selected }),
  };
}

// The API has already applied the Important choice to these groups.
export function unreadCount(
  groups: UnreadGroups | undefined,
  filters: Pick<NotificationFilters, "from" | "types">,
) {
  if (!groups) return null;

  let total = 0;

  for (const { from, type, count } of groups) {
    if (filters.from && filters.from !== from) continue;

    if (filters.types?.length && !filters.types.includes(type)) continue;

    total += count;
  }

  return total;
}

export function inboxSummary(search: InboxSearch, count: number) {
  const filters = [filterLabels[search.view ?? "unread"]];

  if (search.from) filters.push(filterLabels[search.from]);

  if (search.important) filters.push(filterLabels.important);

  for (const type of search.types ?? []) filters.push(typeLabels[type]);

  const result = count === 1 ? "1 notification" : `${count} notifications`;

  return `${filters.join(", ")}. ${result} shown.`;
}
