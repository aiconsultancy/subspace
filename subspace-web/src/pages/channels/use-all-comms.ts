import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import {
  useChannelRequestCounts,
  useChannelStatuses,
} from "@/integrations/channels/queries.ts";
import { operatedFleetsQuery } from "@/integrations/fleets/queries.ts";

import { useFleetScope } from "./use-fleet-scope.ts";

import { countComms } from "./comms-count.ts";
import { openRequests } from "./requests.ts";
import { useShellChats } from "./use-shell-chats.ts";
import { useStatusCheck } from "./use-status-check.ts";

/** How often the roles and the count are read; an open Channels page reads the count more often. */
const refreshMs = 60_000;

/** The shell owns the chats so leaving Channels can keep one fleet connected. */
export function useAllComms(detailed: boolean) {
  const { api } = useServices();

  // A page that watches no projects gets no event when a role changes.
  const {
    data: operated = [],
    dataUpdatedAt,
    error,
  } = useQuery({
    ...operatedFleetsQuery(api),
    refetchInterval: refreshMs,
  });

  const filter = useFleetScope();
  const listed = operated.filter((item) => filter.includes(item));

  const counts = useChannelRequestCounts(
    !detailed && listed.length > 0,
    refreshMs,
  );

  const statuses = useChannelStatuses(
    listed.map(({ id }) => id),
    refreshMs,
    detailed,
  );

  // Home shows every fleet, whatever the filter.
  useStatusCheck(detailed && operated.length > 0);

  const messages = useShellChats(operated, listed, dataUpdatedAt, error);

  // Switching pages can enable an older cache entry. Prefer the latest
  // successful read in scope. Never fall back after an access refusal.
  let requests = 0;

  for (const { id } of listed) {
    const status = statuses.get(id);
    const count = counts.items?.find((item) => item.fleetId === id)?.count;

    const both = status?.items !== undefined && count !== undefined;
    const fallback = detailed ? !status?.isPending : counts.pending;
    const useStatus = both ? status.dataUpdatedAt > counts.updatedAt : fallback;

    requests += useStatus
      ? openRequests(status?.items ?? []).length
      : (count ?? 0);
  }

  return operated.length === 0 ? null : countComms(requests, messages);
}
