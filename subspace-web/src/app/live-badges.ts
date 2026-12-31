import { hashKey } from "@tanstack/react-query";

import { channelKeys } from "@/integrations/channels/keys.ts";
import { badgeRecoveryMs } from "@/integrations/live/hooks.ts";
import { notificationKeys } from "@/integrations/notifications/keys.ts";
import { isRecord } from "@/lib/is-record.ts";

import type {
  QueryClient,
  QueryFilters,
  QueryKey,
} from "@tanstack/react-query";
import type { operations } from "@/lib/api/generated/schema.d.ts";
import type { LiveEvent } from "@/lib/live/live-updates.ts";

type Counts =
  operations["fleets.channelRequestCounts"]["responses"][200]["content"]["application/json"]["items"];

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Cancel an older read before writing the count. Its response must not win. */
function replace(client: QueryClient, queryKey: QueryKey, value: unknown) {
  void client.cancelQueries({ queryKey, exact: true });
  client.setQueryData(queryKey, value);
}

// Invalidation alone joins a pending first read, even if it predates the event.
function refresh(client: QueryClient, filters: QueryFilters) {
  void client.cancelQueries(filters);
  void client.invalidateQueries(filters);
}

function inbox(client: QueryClient, data: unknown) {
  const all = notificationKeys.counts({});

  if (
    !isRecord(data) ||
    !count(data["total"]) ||
    !Array.isArray(data["groups"])
  )
    return;

  const groups: unknown[] = data["groups"];

  if (
    !groups.every(
      (group) =>
        isRecord(group) &&
        typeof group["type"] === "string" &&
        (group["from"] === "people" || group["from"] === "agents") &&
        count(group["count"]),
    )
  )
    return;

  replace(client, all, data);
  // Only the server defines important and filtered counts. Refresh active
  // breakdowns and lists, leaving inactive pages stale for their next visit.
  refresh(client, {
    queryKey: notificationKeys.all,
    predicate: (query) => query.queryHash !== hashKey(all),
  });
}

function channel(client: QueryClient, data: unknown) {
  if (!isRecord(data)) return;

  const { fleetId, count: next } = data;

  if (typeof fleetId !== "string" || !count(next)) return;

  const queryKey = channelKeys.counts;
  const directory = client.getQueryState<Counts>(queryKey);
  const items = directory?.data;

  // A single fleet is never a complete replacement for the directory.
  if (
    items?.some((item) => item.fleetId === fleetId) &&
    directory &&
    Date.now() - directory.dataUpdatedAt < badgeRecoveryMs &&
    !directory.isInvalidated &&
    directory.fetchStatus === "idle" &&
    // Patching the aggregate would date every fleet as new, including any
    // whose detailed read has already superseded the directory.
    items.every(
      (item) =>
        (client.getQueryState(channelKeys.statuses(item.fleetId))
          ?.dataUpdatedAt ?? 0) <= directory.dataUpdatedAt,
    )
  ) {
    client.setQueryData(
      queryKey,
      items.map((item) =>
        item.fleetId === fleetId ? { fleetId, count: next } : item,
      ),
      // A partial push never postpones recovery of the rest of the directory.
      { updatedAt: directory.dataUpdatedAt },
    );
  } else {
    refresh(client, { queryKey });
  }

  refresh(client, { queryKey: channelKeys.statuses(fleetId) });
}

export function applyBadge(client: QueryClient, event: LiveEvent) {
  if (event.type === "notificationsChanged") inbox(client, event.data);

  if (event.type === "channelStatusChanged") channel(client, event.data);
}
