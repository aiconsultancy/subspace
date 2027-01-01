import { invalidateShown } from "@/lib/query-client.ts";

import { projectEvidenceKeys } from "./keys.ts";
import { retireEvidenceCursor } from "./results.ts";

import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { ProjectEvidenceSnapshot } from "./types.ts";

/** Cancel old reads before retiring their cursors, without dropping accepted rows. */
export function restartProjectEvidence(
  client: QueryClient,
  queryKey: QueryKey,
) {
  const filters = { queryKey };

  void client.cancelQueries(filters);
  client.setQueriesData<ProjectEvidenceSnapshot>(filters, (snapshot) =>
    snapshot === undefined ? undefined : retireEvidenceCursor(snapshot),
  );
  void invalidateShown(client, filters);
}

/** Start the project's next evidence read at page one across all filters. */
export function invalidateProjectEvidence(
  client: QueryClient,
  project: string,
) {
  restartProjectEvidence(client, projectEvidenceKeys.project(project));
}
