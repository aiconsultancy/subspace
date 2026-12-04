import {
  keepPreviousData,
  queryOptions,
  useQueries,
  useQuery,
} from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";

import {
  countIssues,
  fetchActivity,
  fetchAssignable,
  fetchAttachments,
  fetchChildren,
  fetchDecisionKey,
  fetchFollowing,
  fetchIssue,
  fetchIssues,
  fetchLabels,
  fetchMilestones,
  fetchRelations,
  fetchThreads,
  fetchTrackers,
  fetchWorkflow,
} from "./api.ts";
import { issueKeys } from "./keys.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { IssueQuery } from "./types.ts";

/** The rows of an issue list. Refreshes and new filters keep the last rows on screen. */
export function issueListQuery(api: ApiClient, query: IssueQuery) {
  return queryOptions({
    queryKey: issueKeys.list(query),
    queryFn: async () => fetchIssues(api, query),
    placeholderData: keepPreviousData,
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

export function useIssue(key: string) {
  const { api } = useServices();

  return useQuery(issueQuery(api, key));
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

export function useRelations(key: string, enabled: boolean) {
  const { api } = useServices();

  return useQuery({
    queryKey: issueKeys.relations(key),
    queryFn: async () => fetchRelations(api, key),
    enabled,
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

export function useFollowing(key: string, userId: string, enabled: boolean) {
  const { api } = useServices();

  return useQuery({
    queryKey: issueKeys.following(key),
    queryFn: async () => fetchFollowing(api, key, userId),
    enabled,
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

export function useAssignable(projectKey: string | null, enabled = true) {
  const { api } = useServices();

  return useQuery({
    queryKey: issueKeys.assignable(projectKey ?? ""),
    queryFn: async () => fetchAssignable(api, projectKey ?? ""),
    enabled: enabled && projectKey !== null,
    staleTime: 5 * 60_000,
  });
}

export function useMilestones(projectKey: string | null, enabled = true) {
  const { api } = useServices();

  return useQuery({
    queryKey: issueKeys.milestones(projectKey ?? ""),
    queryFn: async () => fetchMilestones(api, projectKey ?? ""),
    enabled: enabled && projectKey !== null,
  });
}

/** Keys of the decisions an issue's activity logged, by id. */
export function useDecisionKeys(ids: readonly string[]) {
  const { api } = useServices();

  const results = useQueries({
    queries: ids.map((id) => ({
      queryKey: issueKeys.decisionKey(id),
      queryFn: async () => fetchDecisionKey(api, id),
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
