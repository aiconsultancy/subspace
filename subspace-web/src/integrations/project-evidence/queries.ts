import { infiniteQueryOptions, useInfiniteQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo } from "react";

import { useServices } from "@/app/services-context.ts";
import { useLiveRefresh } from "@/integrations/live/hooks.ts";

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

  const options = useMemo(
    () =>
      infiniteQueryOptions({
        queryKey: [
          ...projectEvidenceKeys.project(key),
          { state, groupBy, addedBy, q },
        ],
        initialPageParam: undefined as string | undefined,
        getNextPageParam: (page: ProjectEvidence) =>
          page.nextCursor ?? undefined,
        queryFn: async ({ pageParam, signal }) =>
          fetchProjectEvidence(
            api,
            key,
            { state, groupBy, addedBy, q },
            pageParam,
            signal,
          ),
      }),
    [api, key, state, groupBy, addedBy, q],
  );

  const list = useInfiniteQuery({
    ...options,
    enabled: project !== null,
    select: projectEvidenceResults,
  });

  const restart = useCallback(async () => {
    const snapshot = { queryKey: options.queryKey, exact: true };

    void queryClient.cancelQueries(snapshot);

    // Replace the snapshot only once the fresh first page arrives.
    try {
      await queryClient.infiniteQuery({ ...options, pages: 1, staleTime: 0 });
    } catch {
      // An active page shows the refresh error. If it left during the
      // restart, discard the abandoned snapshot before it can reopen.
      queryClient.removeQueries({ ...snapshot, type: "inactive" });
    }
  }, [options, queryClient]);

  const snapshotChanged = list.data?.snapshotChanged;

  useEffect(() => {
    if (snapshotChanged) void restart();
  }, [snapshotChanged, restart]);

  // Evidence writes arrive as ordinary issue changes. Reconnection may also
  // have missed a change, so restart the active snapshot and forget old filters.
  useLiveRefresh(project === null ? [] : [project], () => {
    if (project === null) return;

    queryClient.removeQueries({
      queryKey: projectEvidenceKeys.project(project),
      type: "inactive",
    });
    void restart();
  });

  return list;
}
