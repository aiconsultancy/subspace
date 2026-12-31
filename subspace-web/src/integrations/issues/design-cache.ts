import { documentKeys } from "@/integrations/documents/keys.ts";
import { refreshReads } from "@/integrations/live/refresh.ts";

import { issueKeys } from "./keys.ts";

import type { QueryClient } from "@tanstack/react-query";
import type { fetchDesigns } from "./api.ts";

/** Invalidation joins an initial read, even if it predates the live change.
 * Start that read again before invalidating the key or its parent, and at
 * once: nothing is on screen until it ends. */
function restartPending(client: QueryClient, queryKey: readonly string[]) {
  if (client.getQueryState(queryKey)?.status !== "pending") return;

  void client.cancelQueries({ queryKey });
  void client.invalidateQueries({ queryKey });
}

export function invalidateDesignProposals(
  client: QueryClient,
  issueId: string,
) {
  const queryKey = issueKeys.designProposals(issueId);
  restartPending(client, queryKey);
  refreshReads(client, { queryKey });
}

/** Refresh cached histories before the issue's design list changes. A
 * snapshot is immutable and the gallery reads each new one by number. */
export function invalidateDesignHistory(
  client: QueryClient,
  issueId: string,
  mode: "issue" | "decision",
) {
  restartPending(client, issueKeys.designs(issueId));

  if (mode === "issue")
    restartPending(client, issueKeys.designProposals(issueId));

  const designs = client.getQueryData<Awaited<ReturnType<typeof fetchDesigns>>>(
    issueKeys.designs(issueId),
  );

  for (const design of designs?.items ?? []) {
    if (design.issueId !== issueId || design.type !== "design") continue;
    const queryKey = documentKeys.revisions(design.id);

    if (client.getQueryState(queryKey)) refreshReads(client, { queryKey });
  }
}
