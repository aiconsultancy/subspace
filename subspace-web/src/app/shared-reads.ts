import { decisionKeys } from "@/integrations/decisions/keys.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { changesDecision } from "@/integrations/live/decision-actions.ts";
import { dropRefreshes, refreshReads } from "@/integrations/live/refresh.ts";
import { refKeys } from "@/integrations/refs/keys.ts";
import { refreshDecisionCards } from "@/integrations/refs/refresh.ts";

import type { Query, QueryClient } from "@tanstack/react-query";
import type { LiveEvent } from "@/lib/live/live-updates.ts";
import type { Services } from "./services.ts";

const isDetail = ({ queryKey }: Query) =>
  queryKey.length === issueKeys.details.length + 1 &&
  queryKey[1] === issueKeys.details[1];

const inCapitals = (name: unknown) => String(name).toUpperCase();

/**
 * Refreshes what every page shares: the tiles, the issue and decision details,
 * and the decision lists and counts. Other issue reads are only marked stale
 * when nothing shows them, as the stream stays open without their page.
 */
function refreshShared(client: QueryClient, event: LiveEvent) {
  const missed = event.type === "ready" && event.reconnected;
  const change = event.type === "issueChanged" ? event.change : null;

  if (change || missed) {
    // An address can have the issue's ID in capitals.
    const names = change && [
      inCapitals(change.identifier),
      inCapitals(change.issueId),
    ];

    refreshReads(client, {
      queryKey: issueKeys.details,
      predicate: (query) =>
        isDetail(query) &&
        (names === null || names.includes(inCapitals(query.queryKey.at(-1)))),
    });
    // Whoever waits for another issue, such as a form, gets it without a second read.
    refreshReads(client, {
      queryKey: issueKeys.all,
      type: "inactive",
      predicate: (query) =>
        !isDetail(query) || query.state.fetchStatus === "idle",
    });
    refreshReads(client, {
      queryKey: change ? refKeys.ref("issue", change.identifier) : refKeys.all,
    });
  }

  const decision =
    event.type === "decisionChanged" && changesDecision(event.action)
      ? event
      : null;

  if (decision) {
    const { decisionId, identifier } = decision;

    refreshDecisionCards(client, [decisionId, identifier]);

    // Its page reads it by either name, and can be opened again from the list.
    for (const name of [decisionId, identifier])
      if (name !== null)
        refreshReads(client, { queryKey: decisionKeys.detail(name) });

    if (decisionId !== null)
      refreshReads(client, { queryKey: decisionKeys.revisions(decisionId) });
  }

  if (missed)
    refreshReads(client, { queryKey: decisionKeys.all, type: "inactive" });

  // A decision no longer shows a primary issue that moved to another project.
  if (missed || decision || change?.action === "issueMoved")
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
    dropRefreshes(queryClient);
  };
}
