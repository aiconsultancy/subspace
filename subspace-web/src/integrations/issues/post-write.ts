import { refreshReads } from "@/integrations/live/refresh.ts";
import { invalidateProjectEvidence } from "@/integrations/project-evidence/invalidation.ts";

import { issueKeys } from "./keys.ts";

import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { IssueDetail } from "./types.ts";

const evidenceLists = {
  queryKey: issueKeys.all,
  predicate: ({ queryKey: [, kind, filters] }: { queryKey: QueryKey }) =>
    (kind === issueKeys.lists[1] || kind === issueKeys.counts[1]) &&
    typeof filters === "object" &&
    filters !== null &&
    "hasEvidence" in filters &&
    filters.hasEvidence !== undefined,
};

/**
 * Shows a saved issue, unless a newer version was read meanwhile. A read that
 * is under way may have the issue from before the save: it is dropped, and the
 * issue is read again, for what somebody else changed since.
 */
export function cacheSaved(
  client: QueryClient,
  reference: string,
  saved: IssueDetail,
) {
  const detail = { queryKey: issueKeys.detail(reference), exact: true };
  const reading = client.isFetching(detail) > 0;

  void client.cancelQueries(detail);
  client.setQueryData<IssueDetail>(detail.queryKey, (current) =>
    current && current.version > saved.version ? current : saved,
  );

  if (reading) refreshReads(client, detail);
}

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
  projects: readonly string[],
) {
  for (const project of new Set(projects))
    invalidateProjectEvidence(client, project);

  await refreshIssueLists(client);
}

/** Refresh evidence-filtered lists while the issue's project is being resolved. */
export async function refreshAfterEvidenceWrite(
  client: QueryClient,
  project: Promise<string | null>,
) {
  const restartProject = async () => {
    const key = await project;

    if (key !== null) invalidateProjectEvidence(client, key);
  };

  // Cancel pending reads before invalidation so they cannot publish stale results.
  void client.cancelQueries(evidenceLists);

  await Promise.all([
    client.invalidateQueries(evidenceLists),
    restartProject(),
  ]);
}
