import { hashKey } from "@tanstack/react-query";

import { channelKeys } from "@/integrations/channels/keys.ts";
import { notificationKeys } from "@/integrations/notifications/keys.ts";
import { isRecord } from "@/lib/is-record.ts";

import type { QueryClient, QueryKey } from "@tanstack/react-query";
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
  void client.invalidateQueries({
    queryKey: notificationKeys.all,
    predicate: (query) => query.queryHash !== hashKey(all),
  });
}

function channel(client: QueryClient, data: unknown) {
  if (!isRecord(data)) return;

  const { fleetId, count: next } = data;

  if (typeof fleetId !== "string" || !count(next)) return;

  const queryKey = channelKeys.counts;
  const items = client.getQueryData<Counts>(queryKey);

  // A single fleet is never a complete replacement for the directory.
  if (
    items?.some((item) => item.fleetId === fleetId) &&
    !client.isFetching({ queryKey })
  ) {
    replace(
      client,
      queryKey,
      items.map((item) =>
        item.fleetId === fleetId ? { fleetId, count: next } : item,
      ),
    );
  } else {
    void client.invalidateQueries({ queryKey });
  }

  void client.invalidateQueries({ queryKey: channelKeys.statuses(fleetId) });
}

export function applyBadge(client: QueryClient, event: LiveEvent) {
  if (event.type === "notificationsChanged") inbox(client, event.data);

  if (event.type === "channelStatusChanged") channel(client, event.data);
}
