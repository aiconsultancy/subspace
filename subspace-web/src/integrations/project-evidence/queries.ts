import { infiniteQueryOptions, useInfiniteQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo } from "react";

import { useServices } from "@/app/services-context.ts";
import { useLiveRefresh } from "@/integrations/live/hooks.ts";
import { unlessGone } from "@/lib/api/errors.ts";
import { shouldRetry } from "@/lib/query-client.ts";

import { fetchProjectEvidence } from "./api.ts";
import { projectEvidenceKeys } from "./keys.ts";
import { projectEvidenceResults, sameEvidenceSnapshot } from "./results.ts";

import type { ProjectEvidence, ProjectEvidenceFilters } from "./types.ts";

interface Continuation {
  readonly cursor: string;
  readonly snapshot: Pick<ProjectEvidence, "summary" | "groups">;
}

const snapshotChanged = new Error("The project evidence snapshot changed.");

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
        initialPageParam: undefined as Continuation | undefined,
        getNextPageParam: (page: ProjectEvidence, [first]) =>
          page.nextCursor === null || first === undefined
            ? undefined
            : {
                cursor: page.nextCursor,
                snapshot: { summary: first.summary, groups: first.groups },
              },
        retry: (count, error) =>
          error !== snapshotChanged && shouldRetry(count, error),
        queryFn: async ({ pageParam, signal }) => {
          const page = await fetchProjectEvidence(
            api,
            key,
            { state, groupBy, addedBy, q },
            pageParam?.cursor,
            signal,
          );

          if (pageParam && !sameEvidenceSnapshot(pageParam.snapshot, page))
            throw snapshotChanged;

          return page;
        },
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

    const cached = queryClient.getQueryState(options.queryKey);

    if (cached?.data && unlessGone(cached.data, cached.error) === undefined) {
      // Discard inaccessible rows before attempting to read them again.
      await queryClient.resetQueries(snapshot);

      return;
    }

    // Keep every accepted row, but retire its cursor before the reload.
    queryClient.setQueryData(options.queryKey, (data) => {
      const last = data?.pages.at(-1);

      if (!data || !last?.nextCursor) return;

      return {
        ...data,
        pages: [...data.pages.slice(0, -1), { ...last, nextCursor: null }],
      };
    });

    // Replace the snapshot only once the fresh first page arrives.
    try {
      await queryClient.infiniteQuery({ ...options, pages: 1, staleTime: 0 });
    } catch {
      // An active page shows the refresh error. If it left during the
      // restart, discard the abandoned snapshot before it can reopen.
      queryClient.removeQueries({ ...snapshot, type: "inactive" });
    }
  }, [options, queryClient]);

  const rejected = list.error === snapshotChanged;

  useEffect(() => {
    if (rejected) void restart();
  }, [rejected, restart]);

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

  return {
    data: list.data,
    error: list.error,
    hasNextPage: list.hasNextPage,
    isFetching: list.isFetching || rejected,
    isFetchNextPageError: list.isFetchNextPageError && !rejected,
    isRefetchError: list.isRefetchError && !rejected,
    restart,
    handleMore: () => {
      // The reload effect may be waiting for the rejected fetch to render.
      if (
        queryClient.getQueryState(options.queryKey)?.error === snapshotChanged
      )
        return;

      void list.fetchNextPage({ cancelRefetch: false });
    },
  };
}
