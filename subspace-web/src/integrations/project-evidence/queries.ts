import { infiniteQueryOptions, useInfiniteQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo } from "react";

import { useServices } from "@/app/services-context.ts";
import { useLiveRefresh } from "@/integrations/live/hooks.ts";
import { isApiError } from "@/lib/api/errors.ts";
import { shouldRetry } from "@/lib/query-client.ts";

import { fetchProjectEvidence } from "./api.ts";
import { projectEvidenceKeys } from "./keys.ts";
import { projectEvidenceResults, sameEvidenceSnapshot } from "./results.ts";

import type {
  InfiniteData,
  QueryClient,
  QueryFunctionContext,
  QueryKey,
} from "@tanstack/react-query";
import type { ProjectEvidence, ProjectEvidenceFilters } from "./types.ts";

interface Continuation {
  readonly cursor: string;
  readonly snapshot: Pick<ProjectEvidence, "summary" | "groups">;
}

const snapshotChanged = new Error("The project evidence snapshot changed.");

const pagination = {
  initialPageParam: undefined as Continuation | undefined,
  getNextPageParam: (page: ProjectEvidence, [first]: ProjectEvidence[]) =>
    page.nextCursor === null || first === undefined
      ? undefined
      : {
          cursor: page.nextCursor,
          snapshot: { summary: first.summary, groups: first.groups },
        },
  retry: (count: number, error: Error) =>
    error !== snapshotChanged && shouldRetry(count, error),
};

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

async function restartProjectEvidence(
  queryClient: QueryClient,
  queryKey: QueryKey,
) {
  const snapshot = { queryKey, exact: true };
  const query = queryClient.getQueryCache().find<ProjectEvidence>({ queryKey });
  const queryFn = query?.options.queryFn;

  if (typeof queryFn !== "function") return;

  // The cache exposes query functions without their page-param type.
  const readPage: (
    context: QueryFunctionContext<QueryKey, Continuation | undefined>,
  ) => ProjectEvidence | Promise<ProjectEvidence> = queryFn;

  void queryClient.cancelQueries(snapshot);

  // Keep every accepted row, but retire its cursor before the reload.
  queryClient.setQueryData<InfiniteData<ProjectEvidence>>(queryKey, (data) => {
    const last = data?.pages.at(-1);

    if (!data || !last?.nextCursor) return;

    return {
      ...data,
      pages: [...data.pages.slice(0, -1), { ...last, nextCursor: null }],
    };
  });

  // Replace the snapshot only once the fresh first page arrives.
  try {
    await queryClient.infiniteQuery({
      queryKey,
      queryFn: readPage,
      ...pagination,
      pages: 1,
      staleTime: 0,
    });
  } catch {
    // An active page shows the refresh error. If it left during the
    // restart, discard the abandoned snapshot before it can reopen.
    queryClient.removeQueries({ ...snapshot, type: "inactive" });
  }
}

/** Forget inactive filters and reload any visible snapshot from page one. */
export async function refreshProjectEvidence(
  queryClient: QueryClient,
  project: string,
) {
  const projectKey = { queryKey: projectEvidenceKeys.project(project) };

  queryClient.removeQueries({ ...projectKey, type: "inactive" });

  const active = queryClient
    .getQueryCache()
    .findAll({ ...projectKey, type: "active" });

  await Promise.all(
    active.map(async ({ queryKey }) =>
      restartProjectEvidence(queryClient, queryKey),
    ),
  );
}

/** One project and filter set, with the rest of the pages pulled on demand. */
export function useProjectEvidence(
  project: string | null,
  filters: ProjectEvidenceFilters,
) {
  const { api, queryClient } = useServices();
  const key = project ?? "";
  const { state, groupBy, addedBy, q } = filters;

  const options = useMemo(() => {
    const projectKey = projectEvidenceKeys.project(key);

    return infiniteQueryOptions({
      queryKey: [...projectKey, { state, groupBy, addedBy, q }],
      ...pagination,
      queryFn: async ({ client, pageParam, queryKey, signal }) => {
        const page = await fetchProjectEvidence(
          api,
          key,
          { state, groupBy, addedBy, q },
          pageParam?.cursor,
          signal,
        ).catch((error: unknown) => {
          if (
            !signal.aborted &&
            isApiError(error) &&
            (error.kind === "forbidden" ||
              error.kind === "accessRequired" ||
              error.kind === "notFound")
          )
            discardProjectEvidence(client, projectKey, queryKey);

          throw error;
        });

        if (pageParam && !sameEvidenceSnapshot(pageParam.snapshot, page))
          throw snapshotChanged;

        return page;
      },
    });
  }, [api, key, state, groupBy, addedBy, q]);

  const list = useInfiniteQuery({
    ...options,
    enabled: project !== null,
    select: projectEvidenceResults,
  });

  const restart = useCallback(
    async () => restartProjectEvidence(queryClient, options.queryKey),
    [options, queryClient],
  );

  const rejected = list.error === snapshotChanged;

  useEffect(() => {
    if (rejected) void restart();
  }, [rejected, restart]);

  // Evidence writes arrive as ordinary issue changes. Reconnection may also
  // have missed a change, so restart the active snapshot and forget old filters.
  useLiveRefresh(project === null ? [] : [project], () => {
    if (project !== null) void refreshProjectEvidence(queryClient, project);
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
