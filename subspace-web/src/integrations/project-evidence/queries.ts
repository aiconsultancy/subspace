import { useInfiniteQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { useLiveRefresh } from "@/integrations/live/hooks.ts";
import { isApiError } from "@/lib/api/errors.ts";
import { shouldRetry } from "@/lib/query-client.ts";

import { fetchProjectEvidence, staleCursorType } from "./api.ts";
import {
  invalidateProjectEvidence,
  restartProjectEvidence,
} from "./invalidation.ts";
import { projectEvidenceKeys } from "./keys.ts";
import { matchesEvidenceDirectory, projectEvidenceResults } from "./results.ts";

import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { EvidenceContinuation, ProjectEvidenceFilters } from "./types.ts";

function projectReadDenied(error: unknown) {
  return (
    isApiError(error) &&
    (error.kind === "forbidden" ||
      error.kind === "accessRequired" ||
      error.kind === "notFound")
  );
}

function staleCursor(error: unknown) {
  return (
    isApiError(error, "refused") && error.problem?.type === staleCursorType
  );
}

function discardProjectEvidence(
  client: QueryClient,
  project: string,
  deniedKey: QueryKey,
) {
  const cache = client.getQueryCache();
  const denied = cache.find({ queryKey: deniedKey });

  for (const query of cache.findAll({
    queryKey: projectEvidenceKeys.project(project),
  })) {
    if (query === denied) {
      // Keep the denying read running so it can publish its error.
      query.setState({ data: undefined, dataUpdatedAt: 0 });
    } else if (query.getObserversCount() > 0) {
      query.reset();
    } else {
      cache.remove(query);
    }
  }
}

/** One cached snapshot per project and filter set, with more pages on demand. */
export function useProjectEvidence(
  project: string | null,
  filters: ProjectEvidenceFilters,
) {
  const { api, queryClient } = useServices();
  const key = project ?? "";
  const queryKey = projectEvidenceKeys.list(key, filters);

  const list = useInfiniteQuery({
    queryKey,
    enabled: project !== null,
    initialPageParam: undefined as EvidenceContinuation | undefined,
    getNextPageParam: (page, [first]) =>
      page.nextCursor === null || first === undefined
        ? undefined
        : {
            cursor: page.nextCursor,
            directory: { groups: first.groups, summary: first.summary },
          },
    queryFn: async ({ client, pageParam, signal }) => {
      try {
        const page = await fetchProjectEvidence(
          api,
          key,
          filters,
          pageParam?.cursor,
          signal,
        );

        if (
          !signal.aborted &&
          pageParam !== undefined &&
          !matchesEvidenceDirectory(pageParam.directory, page)
        ) {
          restartProjectEvidence(client, queryKey);
        }

        return page;
      } catch (error) {
        if (!signal.aborted) {
          if (projectReadDenied(error))
            discardProjectEvidence(client, key, queryKey);
          else if (pageParam !== undefined && staleCursor(error))
            restartProjectEvidence(client, queryKey);
        }

        throw error;
      }
    },
    select: projectEvidenceResults,
  });

  const data = projectReadDenied(list.error) ? undefined : list.data;

  const restartRequired =
    list.isFetchNextPageError &&
    !shouldRetry(0, list.error) &&
    data !== undefined;

  const hasNextPage =
    list.hasNextPage && !restartRequired && data !== undefined;

  // Reconnection may have missed an issue change: start at page one too.
  useLiveRefresh(project === null ? [] : [project], () => {
    if (project !== null) invalidateProjectEvidence(queryClient, project);
  });

  return {
    data,
    error: list.error,
    hasNextPage,
    isFetching: list.isFetching,
    isFetchNextPageError: list.isFetchNextPageError,
    isRefetchError:
      list.isError && !list.isFetchNextPageError && data !== undefined,
    restartRequired,
    handleRestart: () => {
      restartProjectEvidence(queryClient, queryKey);
    },
    handleMore: () => {
      if (hasNextPage) void list.fetchNextPage({ cancelRefetch: false });
    },
  };
}
