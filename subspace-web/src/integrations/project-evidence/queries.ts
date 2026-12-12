import { useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";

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
  const { api, queryClient } = useServices();
  const key = project ?? "";
  const { state, groupBy, addedBy, q } = filters;

  const queryKey = useMemo(
    () => [...projectEvidenceKeys.project(key), { state, groupBy, addedBy, q }],
    [key, state, groupBy, addedBy, q],
  );

  const list = useInfiniteQuery({
    queryKey,
    enabled: project !== null,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page: ProjectEvidence) => page.nextCursor ?? undefined,
    select: projectEvidenceResults,
    queryFn: async ({ pageParam, signal }) =>
      fetchProjectEvidence(api, key, filters, pageParam, signal),
  });

  const snapshotChanged = list.data?.snapshotChanged;

  useEffect(() => {
    if (project !== null && snapshotChanged)
      void queryClient.resetQueries({ queryKey, exact: true });
  }, [project, snapshotChanged, queryClient, queryKey]);

  return list;
}
