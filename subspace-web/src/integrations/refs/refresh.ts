import { refKeys } from "./keys.ts";
import { servesReferenceCards } from "./support.ts";

import type { QueryClient } from "@tanstack/react-query";

/** Invalidation joins a first read, even if it predates the live change.
 * Cancel that read before invalidating the tiles. */
function refresh(client: QueryClient, queryKey: readonly string[]) {
  void client.cancelQueries({
    queryKey,
    predicate: ({ state }) => state.status === "pending",
  });
  void client.invalidateQueries({ queryKey });
}

/** Reads one issue's tiles again, or without an identifier every tile. */
export function refreshTiles(client: QueryClient, identifier?: string) {
  refresh(client, identifier ? refKeys.ref("issue", identifier) : refKeys.all);
}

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
      if (name !== null) refresh(client, refKeys.ref("decision", name));
}
