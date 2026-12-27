import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { useChannelStatuses } from "@/integrations/channels/queries.ts";
import { useAllChats } from "@/integrations/chat/use-chats.ts";
import {
  fleetDirectoryQuery,
  operatedFleetsQuery,
} from "@/integrations/fleets/queries.ts";

import { fleetChannels } from "./channels.ts";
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
export function useAllComms() {
  const { api } = useServices();
  const chats = useAllChats();

  // A page that watches no projects gets no event when a role changes.
  const { data: operated = [] } = useQuery({
    ...operatedFleetsQuery(api),
    refetchInterval: refreshMs,
  });

  const { data: directory = [] } = useQuery({
    ...fleetDirectoryQuery(api),
    enabled: operated.some(({ id }) => chats.get(id) !== null),
  });

  const statuses = useChannelStatuses(
    operated.map(({ id }) => id),
    refreshMs,
  );

  const messages = useCommsMessages(
    operated.flatMap(({ id, canMessage }) => {
      const fleet = directory.find((entry) => entry.id === id);

      return fleet === undefined ? [] : [fleetChannels(fleet, canMessage)];
    }),
  );

  const requests = [...statuses.values()].flatMap(({ items }) =>
    openRequests(items ?? []),
  );

  return operated.length === 0 ? null : countComms(requests.length, messages);
}
