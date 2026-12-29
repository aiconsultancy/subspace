import type { ApiClient } from "@/lib/api/client.ts";
import type { NotificationFilters, NotificationQuery } from "./types.ts";

function filterQuery({ types, from, important }: NotificationFilters) {
  return {
    ...(types?.length && { types: types.join(",") }),
    ...(from && { from }),
    ...(important && { important: "true" as const }),
  };
}

export async function fetchNotifications(
  api: ApiClient,
  filters: NotificationFilters,
  unread: boolean,
  cursor: string | undefined,
  signal: AbortSignal,
) {
  const query: NotificationQuery = {
    ...filterQuery(filters),
    limit: "25",
    unreadOnly: unread ? "true" : "false",
    ...(cursor !== undefined && { cursor }),
  };

  return api.unwrap(
    api.client.GET("/api/v1/notifications", { params: { query }, signal }),
  );
}

export async function fetchUnreadCounts(
  api: ApiClient,
  filters: NotificationFilters,
  signal: AbortSignal,
) {
  return api.unwrap(
    api.client.GET("/api/v1/notifications/unread-counts", {
      params: { query: filterQuery(filters) },
      signal,
    }),
  );
}

export async function markNotification(
  api: ApiClient,
  notificationId: string,
  read: boolean,
) {
  const params = { path: { notificationId } };

  return api.unwrap(
    api.client.POST(
      read
        ? "/api/v1/notifications/{notificationId}/read"
        : "/api/v1/notifications/{notificationId}/unread",
      { params },
    ),
  );
}

export async function markMatchingRead(
  api: ApiClient,
  filters: NotificationFilters,
) {
  return api.unwrap(
    api.client.POST("/api/v1/notifications/read-all", { body: filters }),
  );
}
