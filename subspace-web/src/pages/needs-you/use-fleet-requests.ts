import { useServices } from "@/app/services-context.ts";
import { operatedFleetsQuery } from "@/integrations/fleets/queries.ts";
import {
  fleetRequests,
  useOperatedChannels,
} from "@/pages/channels/use-channels.ts";

import { useReadRefused } from "./use-read-refused.ts";

/** As often as the menu reads the fleets' statuses for its count. */
const refreshMs = 60_000;

/** What the person's fleets ask; a decision that several fleets ask for shows once. */
export function useFleetRequests() {
  const { api } = useServices();

  const { directory, operated, fleets, statuses } =
    useOperatedChannels(refreshMs);

  const refused = useReadRefused(operatedFleetsQuery(api).queryKey, operated);
  const all = fleetRequests(fleets ?? [], statuses);

  const requests = all.filter(
    ({ request: { id, kind } }, index) =>
      kind !== "decision" ||
      all.findIndex(({ request }) => request.id === id) === index,
  );

  const reads = [
    operated,
    directory,
    ...Array.from(statuses.values(), ({ items, ...read }) => ({
      ...read,
      data: items,
    })),
  ];

  const missing = reads.filter(({ data }) => data === undefined);

  return {
    /** As in the menu: the person operates no fleet, or the API has no fleet roles. */
    closed: refused || operated.data?.length === 0,
    requests,
    /** The reads as one, which has data once every part has. */
    read: {
      data: missing.length === 0 ? requests : undefined,
      isFetched: missing.every((read) => read.isFetched),
      isRefetchError: reads.some(
        ({ data, error }) => data !== undefined && error !== null,
      ),
      refetch: async () => Promise.all(missing.map(({ refetch }) => refetch())),
    },
  };
}
