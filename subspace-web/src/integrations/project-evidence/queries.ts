import { useInfiniteQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { shouldRetry } from "@/lib/query-client.ts";

import { fetchProjectEvidence } from "./api.ts";
import { projectEvidenceKeys } from "./keys.ts";
import { projectEvidenceUnavailable } from "./support.ts";

import type { ProjectEvidence, ProjectEvidenceFilters } from "./types.ts";

/** One project and filter set, with the rest of the pages pulled on demand. */
export function useProjectEvidence(
  project: string | null,
  filters: ProjectEvidenceFilters,
) {
  const { api, queryClient } = useServices();
  const key = project ?? "";

  return useInfiniteQuery({
    queryKey: [...projectEvidenceKeys.project(key), filters],
    enabled: project !== null,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page: ProjectEvidence) => page.nextCursor ?? undefined,
    queryFn: async ({ pageParam, signal }) => {
      try {
        return await fetchProjectEvidence(
          api,
          key,
          filters,
          50,
          pageParam,
          signal,
        );
      } catch (error) {
        if (!signal.aborted && projectEvidenceUnavailable(error))
          queryClient.setQueryData(projectEvidenceKeys.support, false);

        throw error;
      }
    },
    retry: (count, error) =>
      !projectEvidenceUnavailable(error) && shouldRetry(count, error),
  });
}
