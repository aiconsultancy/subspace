import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { useServices } from "@/app/services-context.ts";
import { useLiveRefresh } from "@/integrations/live/hooks.ts";
import { isApiError } from "@/lib/api/errors.ts";

import { fetchProjectEvidence, staleCursorType } from "./api.ts";
import { invalidateProjectEvidence } from "./invalidation.ts";
import { projectEvidenceGeneration, projectEvidenceKeys } from "./keys.ts";
import { projectEvidenceResults } from "./results.ts";

import type {
  InfiniteData,
  QueryClient,
  QueryKey,
} from "@tanstack/react-query";
import type { ProjectEvidence, ProjectEvidenceFilters } from "./types.ts";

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
  projectKey: ReturnType<typeof projectEvidenceKeys.project>,
  deniedKey: QueryKey,
) {
  const cache = client.getQueryCache();
  const denied = cache.find({ queryKey: deniedKey });

  for (const query of cache.findAll({ queryKey: projectKey })) {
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

/** One project and filter set, with the rest of the pages pulled on demand. */
export function useProjectEvidence(
  project: string | null,
  filters: ProjectEvidenceFilters,
) {
  const { api, queryClient } = useServices();
  const key = project ?? "";
  const generationOptions = projectEvidenceGeneration(key);
  const { data: generation = 0 } = useQuery(generationOptions);
  const queryKey = projectEvidenceKeys.list(key, filters, generation);

  const previous = queryClient
    .getQueriesData<InfiniteData<ProjectEvidence, string | undefined>>({
      queryKey: projectEvidenceKeys.filters(key, filters),
    })
    .findLast(
      ([oldKey, data]) => oldKey.at(-1) !== generation && data !== undefined,
    )?.[1];

  const list = useInfiniteQuery({
    queryKey,
    enabled: project !== null,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    queryFn: async ({ client, pageParam, signal }) => {
      try {
        return await fetchProjectEvidence(api, key, filters, pageParam, signal);
      } catch (error) {
        if (!signal.aborted) {
          if (projectReadDenied(error))
            discardProjectEvidence(
              client,
              projectEvidenceKeys.project(key),
              queryKey,
            );
          else if (
            pageParam !== undefined &&
            staleCursor(error) &&
            client.getQueryData(generationOptions.queryKey) === generation
          )
            invalidateProjectEvidence(client, key);
        }

        throw error;
      }
    },
    placeholderData: () => previous,
    select: projectEvidenceResults,
  });

  // Placeholder data lasts until the response. A transient failure still
  // shows the previous generation, with a retry and without its cursor.
  const data = useMemo(
    () =>
      projectReadDenied(list.error)
        ? undefined
        : (list.data ?? (previous && projectEvidenceResults(previous))),
    [list.data, list.error, previous],
  );

  const rejected = staleCursor(list.error);
  const hasNextPage = list.hasNextPage && !rejected && data !== undefined;

  // Evidence writes arrive as ordinary issue changes. Reconnection may also
  // have missed a change, so start a fresh read in either case.
  useLiveRefresh(project === null ? [] : [project], () => {
    if (project !== null) invalidateProjectEvidence(queryClient, project);
  });

  return {
    data,
    error: list.error,
    hasNextPage,
    isFetching: list.isFetching || rejected,
    isFetchNextPageError: list.isFetchNextPageError && !rejected,
    isRefetchError:
      list.isError &&
      !rejected &&
      !list.isFetchNextPageError &&
      data !== undefined,
    handleRestart: () => {
      invalidateProjectEvidence(queryClient, key);
    },
    handleMore: () => {
      if (hasNextPage) void list.fetchNextPage({ cancelRefetch: false });
    },
  };
}
