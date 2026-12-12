import {
  keepPreviousData,
  queryOptions,
  useQueries,
  useQuery,
} from "@tanstack/react-query";

import { useCallback, useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { decisionQuery } from "@/integrations/decisions/queries.ts";

import {
  countIssues,
  fetchActivity,
  fetchArchivedReplies,
  fetchArchivedThreads,
  fetchAttachments,
  fetchChildren,
  fetchIssue,
  fetchIssuePullRequests,
  fetchIssues,
  fetchLabels,
  fetchRelations,
  fetchRemovedAttachments,
  fetchThreads,
  fetchTrackers,
  fetchWorkflow,
} from "./api.ts";
import { issueKeys } from "./keys.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { DecisionDetail } from "@/integrations/decisions/types.ts";
import type { IssueQuery } from "./types.ts";

/**
 * The rows of an issue list. Refreshes and new filters keep the last rows
 * on screen; another project's rows (or its empty answer) do not stand in
 * for this project's.
 */
export function issueListQuery(api: ApiClient, query: IssueQuery) {
  return queryOptions({
    queryKey: issueKeys.list(query),
    queryFn: async () => fetchIssues(api, query),
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[2].project === query.project
        ? previous
        : undefined,
  });
}

export function useIssueList(query: IssueQuery | null) {
  const { api } = useServices();

  return useQuery({
    ...issueListQuery(api, query ?? {}),
    enabled: query !== null,
  });
}

/** How many issues match each query; null entries while loading or after a failure. */
export function useIssueCounts(queries: readonly IssueQuery[], enabled = true) {
  const { api } = useServices();

  return useQueries({
    queries: queries.map((query) => ({
      queryKey: issueKeys.count(query),
      queryFn: async () => countIssues(api, query),
      placeholderData: keepPreviousData,
      enabled,
    })),
  });
}

/**
 * Trackers that may be the parent of a listed sub-issue, read only when a
 * row's parent is not in the list.
 */
export function useTrackers(projectKey: string | null, enabled: boolean) {
  const { api } = useServices();

  return useQuery({
    queryKey: issueKeys.trackers(projectKey),
    queryFn: async () => fetchTrackers(api, projectKey),
    enabled,
  });
}

export function issueQuery(api: ApiClient, key: string) {
  return queryOptions({
    queryKey: issueKeys.detail(key),
    queryFn: async () => fetchIssue(api, key),
  });
}

/** One issue by its key or ID, while `enabled`. */
export function useIssue(key: string, enabled = true) {
  const { api } = useServices();

  return useQuery({ ...issueQuery(api, key), enabled });
}

/** A tracker's sub-issues past the detail's first page. */
export function useChildren(key: string, enabled: boolean) {
  const { api } = useServices();

  return useQuery({
    queryKey: issueKeys.children(key),
    queryFn: async () => fetchChildren(api, key),
    enabled,
  });
}

/**
 * An issue's relations after the detail's first page, read only when that
 * page has a `nextCursor`.
 */
export function useRelations(key: string, cursor: string | null) {
  const { api } = useServices();

  return useQuery({
    queryKey: issueKeys.relationsAfter(key, cursor ?? ""),
    queryFn: async () => fetchRelations(api, key, cursor ?? ""),
    enabled: cursor !== null,
  });
}

export function useAttachments(key: string, enabled: boolean) {
  const { api } = useServices();

  return useQuery({
    queryKey: issueKeys.attachments(key),
    queryFn: async () => fetchAttachments(api, key),
    enabled,
  });
}

export function useIssuePullRequests(key: string, enabled = true) {
  const { api } = useServices();

  return useQuery({
    queryKey: issueKeys.pullRequests(key),
    queryFn: async () => fetchIssuePullRequests(api, key),
    enabled,
  });
}

export function useRemovedAttachments(key: string, enabled: boolean) {
  const { api } = useServices();

  return useQuery({
    queryKey: issueKeys.removedAttachments(key),
    queryFn: async () => fetchRemovedAttachments(api, key),
    enabled,
  });
}

export function useActivity(key: string, enabled: boolean) {
  const { api } = useServices();

  return useQuery({
    queryKey: issueKeys.activity(key),
    queryFn: async () => fetchActivity(api, key),
    enabled,
  });
}

export function useThreads(key: string, enabled: boolean) {
  const { api } = useServices();

  return useQuery({
    queryKey: issueKeys.threads(key),
    queryFn: async () => fetchThreads(api, key),
    enabled,
  });
}

export function useArchivedThreads(
  key: string,
  cursor: string | undefined,
  enabled: boolean,
) {
  const { api } = useServices();

  return useQuery({
    queryKey: issueKeys.archivedThreads(key, cursor),
    queryFn: async () => fetchArchivedThreads(api, key, cursor),
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function useArchivedReplies(
  key: string,
  root: string,
  cursor: string | undefined,
) {
  const { api } = useServices();

  return useQuery({
    queryKey: issueKeys.archivedReplies(key, root, cursor),
    queryFn: async () => fetchArchivedReplies(api, key, root, cursor),
    placeholderData: keepPreviousData,
  });
}

export function useWorkflow(projectKey: string | null) {
  const { api } = useServices();

  return useQuery({
    queryKey: issueKeys.workflow(projectKey ?? ""),
    queryFn: async () => fetchWorkflow(api, projectKey ?? ""),
    enabled: projectKey !== null,
    staleTime: 5 * 60_000,
  });
}

export function useLabels(enabled = true) {
  const { api } = useServices();

  return useQuery({
    queryKey: issueKeys.labels,
    queryFn: async () => fetchLabels(api),
    enabled,
    staleTime: 5 * 60_000,
  });
}

/** Keys of the decisions an issue's activity logged, by id, read through the decisions' cache. */
export function useDecisionKeys(ids: readonly string[]) {
  const { api } = useServices();

  const results = useQueries({
    queries: ids.map((id) => ({
      ...decisionQuery(api, id),
      select: (decision: DecisionDetail) => decision.identifier,
      staleTime: Number.POSITIVE_INFINITY,
      retry: false,
    })),
  });

  return new Map(
    ids.flatMap((id, index) => {
      const key = results[index]?.data;

      return key === undefined ? [] : [[id, key] as const];
    }),
  );
}

/**
 * Looks an issue up by its key on demand (a form checking a key), through
 * the issue's own cache entry. `lookUp` rejects with the API's error.
 */
export function useIssueLookup() {
  const { api, queryClient } = useServices();
  const [isPending, setIsPending] = useState(false);

  const lookUp = useCallback(
    async (key: string) => {
      setIsPending(true);

      return queryClient.query(issueQuery(api, key)).finally(() => {
        setIsPending(false);
      });
    },
    [api, queryClient],
  );

  return { lookUp, isPending };
}
