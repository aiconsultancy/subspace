import type { ApiClient } from "@/lib/api/client.ts";
import type {
  ProjectEvidenceConflict,
  ProjectEvidenceFilters,
  ProjectEvidenceQuery,
} from "./types.ts";

const pageSize = "50";

/** The problem returned when a continuation's result has changed. */
export const staleCursorType =
  "urn:subspace:problem:stale-cursor" satisfies ProjectEvidenceConflict["type"];

/** One page of evidence, with the project-wide summary and group directory. */
export async function fetchProjectEvidence(
  api: ApiClient,
  reference: string,
  filters: ProjectEvidenceFilters,
  cursor: string | undefined,
  signal: AbortSignal,
) {
  const query: ProjectEvidenceQuery = { ...filters, limit: pageSize };

  if (cursor !== undefined) query.cursor = cursor;

  return api.unwrap(
    api.client.GET("/api/v1/projects/{reference}/evidence", {
      params: { path: { reference }, query },
      signal,
    }),
  );
}
