import { decisionKeys } from "@/integrations/decisions/keys.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { changesDecision } from "@/integrations/live/decision-actions.ts";
import { dropRefreshes, refreshReads } from "@/integrations/live/refresh.ts";
import { refKeys } from "@/integrations/refs/keys.ts";
import { refreshDecisionCards } from "@/integrations/refs/refresh.ts";

import { refreshDirectories } from "./directory-reads.ts";

import type { Query, QueryClient } from "@tanstack/react-query";
import type { LiveEvent } from "@/lib/live/live-updates.ts";
import type { Services } from "./services.ts";

const isDetail = ({ queryKey }: Query) =>
  queryKey.length === issueKeys.details.length + 1 &&
  queryKey[1] === issueKeys.details[1];

const inCapitals = (name: unknown) => String(name).toUpperCase();

function refreshDecisionLists(client: QueryClient) {
  for (const queryKey of [decisionKeys.lists, decisionKeys.allCounts])
    refreshReads(client, { queryKey });
}

/** A comment changes only the comments; any other change can bring one too. */
function refreshDecision(
  client: QueryClient,
  {
    decisionId,
    identifier,
    action,
  }: Extract<LiveEvent, { type: "decisionChanged" }>,
) {
  // Without its ID it can be any decision.
  refreshReads(client, {
    queryKey:
      decisionId === null
        ? decisionKeys.all
        : decisionKeys.comments(decisionId),
  });

  if (!changesDecision(action)) return;

  refreshDecisionCards(client, [decisionId, identifier]);
  refreshDecisionLists(client);

  // Its page reads it by either name. One that is not sent can be any decision's.
  for (const name of [decisionId, identifier])
    refreshReads(client, {
      queryKey:
        name === null ? decisionKeys.details : decisionKeys.detail(name),
    });

  if (decisionId !== null)
    refreshReads(client, { queryKey: decisionKeys.revisions(decisionId) });
}

/**
 * Refreshes what every page shares: the tiles, the issue details, all reads
 * of decisions and the directories. Other issue reads are only marked stale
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

  if (event.type === "decisionChanged") refreshDecision(client, event);

  if (missed) refreshReads(client, { queryKey: decisionKeys.all });

  if (missed || event.type === "directoryChanged") refreshDirectories(client);

  // A decision no longer shows a primary issue that moved to another project.
  if (change?.action === "issueMoved") refreshDecisionLists(client);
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
