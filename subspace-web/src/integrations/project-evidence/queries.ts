import { useInfiniteQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";

import { fetchProjectEvidence } from "./api.ts";
import { projectEvidenceKeys } from "./keys.ts";
import { projectEvidenceResults } from "./results.ts";

import type { ProjectEvidence, ProjectEvidenceFilters } from "./types.ts";

/** One project and filter set, with the rest of the pages pulled on demand. */
export function useProjectEvidence(
  project: string | null,
  filters: ProjectEvidenceFilters,
) {
  const { api } = useServices();
  const key = project ?? "";

  return useInfiniteQuery({
    queryKey: [...projectEvidenceKeys.project(key), filters],
    enabled: project !== null,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page: ProjectEvidence) => page.nextCursor ?? undefined,
    select: projectEvidenceResults,
    queryFn: async ({ pageParam, signal }) =>
      fetchProjectEvidence(api, key, filters, pageParam, signal),
  });
}
