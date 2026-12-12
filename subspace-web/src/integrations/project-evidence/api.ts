import { collectPages } from "@/lib/api/pages.ts";

import type { CollectOptions } from "@/lib/api/pages.ts";
import type { ApiClient } from "@/lib/api/client.ts";
import type { ProjectEvidenceQuery } from "./types.ts";

/** One page of evidence, with the project-wide summary and group directory. */
export async function fetchProjectEvidence(
  api: ApiClient,
  reference: string,
  filters: Omit<ProjectEvidenceQuery, "limit" | "cursor">,
  limit: number,
  cursor: string | undefined,
  signal: AbortSignal,
) {
  const options: CollectOptions =
    cursor === undefined
      ? { limit, maxPages: 1 }
      : { limit, maxPages: 1, cursor };

  const { last } = await collectPages(
    async (page) =>
      api.unwrap(
        api.client.GET("/api/v1/projects/{reference}/evidence", {
          params: { path: { reference }, query: { ...filters, ...page } },
          signal,
        }),
      ),
    options,
  );

  return last;
}
