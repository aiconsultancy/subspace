import { invalidateProjectEvidence } from "@/integrations/project-evidence/invalidation.ts";

import { issueKeys } from "./keys.ts";

import type { QueryClient, QueryKey } from "@tanstack/react-query";

const evidenceLists = {
  queryKey: issueKeys.all,
  predicate: ({ queryKey: [, kind, filters] }: { queryKey: QueryKey }) =>
    (kind === issueKeys.lists[1] || kind === issueKeys.counts[1]) &&
    typeof filters === "object" &&
    filters !== null &&
    "hasEvidence" in filters &&
    filters.hasEvidence !== undefined,
};

/** Lists, counts and tracker lists may show the issue: read them again. */
export async function refreshIssueLists(client: QueryClient) {
  await Promise.all([
    client.invalidateQueries({ queryKey: issueKeys.lists }),
    client.invalidateQueries({ queryKey: issueKeys.counts }),
    client.invalidateQueries({ queryKey: issueKeys.allTrackers }),
  ]);
}

/** Refresh successful issue writes without retaining Project evidence's old cursor. */
export async function refreshAfterIssueWrite(
  client: QueryClient,
  project: string,
  scope: "all" | "evidence" = "all",
) {
  invalidateProjectEvidence(client, project);

  if (scope === "all") {
    await refreshIssueLists(client);
  } else {
    // An in-flight read could otherwise publish its result after invalidation.
    void client.cancelQueries(evidenceLists);
    await client.invalidateQueries(evidenceLists);
  }
}
