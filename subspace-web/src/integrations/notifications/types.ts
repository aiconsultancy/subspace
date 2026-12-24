import type { operations } from "@/lib/api/generated/schema.d.ts";

type List = operations["notifications.notifications"];

type ReadAll = operations["notifications.readAll"];

export type NotificationItem =
  List["responses"][200]["content"]["application/json"]["items"][number];

export type NotificationType = NotificationItem["type"];

export type NotificationFilters = NonNullable<
  ReadAll["requestBody"]
>["content"]["application/json"];

export type NotificationQuery = NonNullable<List["parameters"]["query"]>;

export type UnreadGroups =
  operations["notifications.unreadCounts"]["responses"][200]["content"]["application/json"]["groups"];
