import { decisionKeys } from "@/integrations/decisions/keys.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { changesDecision } from "@/integrations/live/decision-actions.ts";
import {
  dropRefreshes,
  refreshReads,
  refreshesBegun,
} from "@/integrations/live/refresh.ts";
import { refKeys } from "@/integrations/refs/keys.ts";

import type {
  Query,
  QueryClient,
  QueryFilters,
  QueryKey,
} from "@tanstack/react-query";
import type { LiveEvent } from "@/lib/live/live-updates.ts";
import type { Services } from "./services.ts";

/** An issue's tile can be read through the issue's detail, so it follows that. */
async function refreshTiles(
  client: QueryClient,
  details: QueryFilters,
  queryKey: QueryKey,
) {
  await refreshesBegun(client, details);
  refreshReads(client, { queryKey });
}

/**
 * Refreshes what every page shares: the tiles, the issue details behind them,
 * and the decision lists and counts. Other issue reads are only marked stale
 * when nothing shows them, as the stream stays open without their page.
 */
function refreshShared(client: QueryClient, event: LiveEvent) {
  const missed = event.type === "ready" && event.reconnected;
  const change = event.type === "issueChanged" ? event.change : null;

  if (change || missed) {
    const details = {
      queryKey: issueKeys.details,
      predicate: ({ queryKey }: Query) =>
        queryKey.length === issueKeys.details.length + 1 &&
        (change === null ||
          queryKey.at(-1) === change.identifier ||
          queryKey.at(-1) === change.issueId),
    };

    refreshReads(client, details);
    refreshReads(client, { queryKey: issueKeys.all, type: "inactive" });
    void refreshTiles(
      client,
      details,
      change ? refKeys.ref("issue", change.identifier) : refKeys.all,
    );
  }

  // A decision no longer shows a primary issue that moved to another project.
  if (missed || changesDecision(event) || change?.action === "issueMoved")
    for (const queryKey of [decisionKeys.lists, decisionKeys.allCounts])
      refreshReads(client, { queryKey });
}

/** Keeps the shared reads current until the returned function runs. */
export function keepSharedReads({
  live,
  queryClient,
  accessResets,
}: Pick<Services, "accessResets" | "live" | "queryClient">) {
  const unsubscribe = live.subscribe((event) => {
    refreshShared(queryClient, event);
  });

  const unregister = accessResets.register(() => {
    dropRefreshes(queryClient);
  });

  return () => {
    unsubscribe();
    unregister();
  };
}
