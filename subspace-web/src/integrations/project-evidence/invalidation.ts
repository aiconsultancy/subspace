import { projectEvidenceGeneration } from "./keys.ts";

import type { QueryClient } from "@tanstack/react-query";

/** Start the project's next evidence read at page one across all filters. */
export function invalidateProjectEvidence(
  client: QueryClient,
  project: string,
) {
  client.setQueryData<number>(
    projectEvidenceGeneration(project).queryKey,
    (generation) => (generation === undefined ? undefined : generation + 1),
  );
}
