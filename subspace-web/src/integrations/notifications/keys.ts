import type { NotificationFilters } from "./types.ts";

export const notificationKeys = {
  all: ["notifications"] as const,
  list: (filters: NotificationFilters, unread: boolean) =>
    ["notifications", "list", filters, unread] as const,
  counts: (filters: NotificationFilters) =>
    ["notifications", "unread-counts", filters] as const,
};
