import { documentKeys } from "@/integrations/documents/keys.ts";

import { issueKeys } from "./keys.ts";

import type { QueryClient } from "@tanstack/react-query";
import type { fetchDesigns } from "./api.ts";

/** Refresh cached histories before the issue's design list changes. A
 * snapshot is immutable and the gallery reads each new one by number. */
export function invalidateDesignHistory(client: QueryClient, issueId: string) {
  // An invalidation would join an initial read started before the live change.
  // Cancel it before the caller refreshes the issue and all its design reads.
  for (const queryKey of [
    issueKeys.designs(issueId),
    issueKeys.designProposals(issueId),
  ]) {
    if (client.getQueryState(queryKey)?.status === "pending")
      void client.cancelQueries({ queryKey });
  }

  const designs = client.getQueryData<Awaited<ReturnType<typeof fetchDesigns>>>(
    issueKeys.designs(issueId),
  );

  for (const design of designs?.items ?? []) {
    if (design.issueId !== issueId || design.type !== "design") continue;
    const queryKey = documentKeys.revisions(design.id);

    if (client.getQueryState(queryKey))
      void client.invalidateQueries({ queryKey });
  }
}
