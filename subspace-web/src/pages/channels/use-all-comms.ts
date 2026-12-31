import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import {
  useChannelRequestCounts,
  useChannelStatuses,
} from "@/integrations/channels/queries.ts";
import { useAllChats } from "@/integrations/chat/use-chats.ts";
import {
  fleetDirectoryQuery,
  operatedFleetsQuery,
} from "@/integrations/fleets/queries.ts";

import { useFleetScope } from "./use-fleet-scope.ts";
import { operatedChannels } from "./channels.ts";
import { countComms } from "./comms-count.ts";
import { openRequests } from "./requests.ts";
import { useCommsMessages } from "./use-comms.ts";

/** How often the roles and the count are read; an open Channels page reads the count more often. */
const refreshMs = 60_000;

/**
 * What waits for the person in every fleet they operate, for the menu; null
 * when they operate none. Only an open Channels page has the chats open, so
 * anywhere else there are no messages to count.
 */
export function useAllComms(detailed: boolean) {
  const { api } = useServices();
  const chats = useAllChats();

  // A page that watches no projects gets no event when a role changes.
  const { data: operated = [] } = useQuery({
    ...operatedFleetsQuery(api),
    refetchInterval: refreshMs,
  });

  const filter = useFleetScope();
  const listed = operated.filter((item) => filter.includes(item));

  const { data: directory = [] } = useQuery({
    ...fleetDirectoryQuery(api),
    enabled: listed.some(({ id }) => chats.get(id) !== null),
  });

  const counts = useChannelRequestCounts(
    !detailed && listed.length > 0,
    refreshMs,
  );

  const statuses = useChannelStatuses(
    listed.map(({ id }) => id),
    refreshMs,
    detailed,
  );

  const messages = useCommsMessages(
    operatedChannels(directory, listed, statuses),
  );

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
