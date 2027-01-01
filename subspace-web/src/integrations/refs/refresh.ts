import { refreshReads } from "@/integrations/live/refresh.ts";

import { refKeys } from "./keys.ts";
import { servesReferenceCards } from "./support.ts";

import type { QueryClient } from "@tanstack/react-query";

/**
 * Reads one decision's cards again, in one call: some tiles ask by its ID and
 * others by its identifier. Without cards each would be a request of its own.
 */
export function refreshDecisionCards(
  client: QueryClient,
  names: readonly (string | null)[],
) {
  if (servesReferenceCards(client))
    for (const name of names)
      if (name !== null)
        refreshReads(client, { queryKey: refKeys.ref("decision", name) });
}
