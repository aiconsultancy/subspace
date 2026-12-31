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
 * Reads every decision's card again: the event has the decision's ID, a tile
 * its identifier, and one call answers for them all. Without cards each tile
 * would be a request of its own.
 */
export function refreshDecisionCards(client: QueryClient) {
  if (servesReferenceCards(client)) refresh(client, refKeys.decisions);
}
