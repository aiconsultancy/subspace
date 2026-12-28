import {
  keepPreviousData,
  queryOptions,
  useInfiniteQuery,
  useIsFetching,
  useQueries,
  useQuery,
} from "@tanstack/react-query";

import { useCallback, useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { fetchDesignProposals } from "@/integrations/decisions/api.ts";
import { decisionQuery } from "@/integrations/decisions/queries.ts";

import {
  countIssues,
  fetchActivity,
  fetchAttachments,
  fetchChildren,
  fetchDesigns,
  fetchIssue,
  fetchIssueEvidenceEntry,
  fetchIssueImages,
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

import type { Query } from "@tanstack/react-query";
import type { ApiClient } from "@/lib/api/client.ts";
import type { DecisionDetail } from "@/integrations/decisions/types.ts";
import type { EvidenceIssue, IssueQuery } from "./types.ts";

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

const firstRead = (query: Query) => !query.isFetched();

/**
 * How many of an issue's parts wait for their first answer. A refresh does
 * not count, nor does another try after a failure.
 */
export function useIssuePartsLoading({ id, identifier }: EvidenceIssue) {
  // Some parts are kept under the ID and some under the key.
  const byId = useIsFetching({
    queryKey: issueKeys.detail(id),
    predicate: firstRead,
  });

  const byKey = useIsFetching({
    queryKey: issueKeys.detail(identifier),
    predicate: firstRead,
  });

  return byId + byKey;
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

  return useInfiniteQuery({
    queryKey: issueKeys.relationsAfter(key, cursor ?? ""),
    initialPageParam: cursor ?? "",
    queryFn: async ({ pageParam, signal }) =>
      fetchRelations(api, key, pageParam, signal),
    getNextPageParam: (page) => page.nextCursor,
    enabled: cursor !== null,
  });
}

export function useDesignProposals(issueId: string, enabled: boolean) {
  const { api } = useServices();

  return useQuery({
    enabled,
    queryKey: issueKeys.designProposals(issueId),
    queryFn: async ({ signal }) => fetchDesignProposals(api, issueId, signal),
    staleTime: 0,
  });
}

export function useDesigns(issueId: string) {
  const { api } = useServices();

  return useQuery({
    queryKey: issueKeys.designs(issueId),
    queryFn: async () => fetchDesigns(api, issueId),
  });
}

export function useIssueImages(issueId: string, enabled: boolean) {
  const { api } = useServices();

  return useQuery({
    queryKey: issueKeys.images(issueId),
    queryFn: async () => fetchIssueImages(api, issueId),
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

/**
 * One evidence entry, read only to settle whether an entry a list read no longer shows was
 * removed. A failure is the answer, so it is not retried.
 */
export function useIssueEvidenceEntry(
  { id: key }: EvidenceIssue,
  evidenceId: string,
  enabled: boolean,
) {
  const { api } = useServices();

  return useQuery({
    queryKey: issueKeys.issueEvidenceEntry(key, evidenceId),
    queryFn: async () => fetchIssueEvidenceEntry(api, key, evidenceId),
    enabled,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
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

/** An issue's activity, keyed by its UUID so a move or an alias reads and refreshes one list. */
export function useActivity({ id }: EvidenceIssue, enabled: boolean) {
  const { api } = useServices();

  return useQuery({
    queryKey: issueKeys.activity(id),
    queryFn: async () => fetchActivity(api, id),
    enabled,
  });
}

export function useThreads(key: string, enabled: boolean, archived = false) {
  const { api } = useServices();

  return useInfiniteQuery({
    queryKey: archived
      ? issueKeys.archivedThreads(key)
      : issueKeys.threads(key),
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) =>
      fetchThreads(api, key, archived, pageParam),
    getNextPageParam: (page) => (archived ? page.nextCursor : null),
    select: ({ pages }) => ({
      items: pages.flatMap((page) => page.items),
      extended: pages.length > 1,
    }),
    enabled,
  });
}

/** A scoped window for a link outside the bounded list of roots or replies. */
export function useCommentLocation(
  issue: EvidenceIssue,
  commentId: string | undefined,
) {
  const { api } = useServices();

  return useQuery({
    queryKey: [...issueKeys.threads(issue.identifier), "location", commentId],
    enabled: commentId !== undefined,
    queryFn: async ({ signal }) => {
      const location = await api.unwrap(
        api.client.GET("/api/v1/issue-comments/{commentId}/location", {
          params: { path: { commentId: commentId ?? "" } },
          signal,
        }),
      );

      return location.issueId === issue.id
        ? { ...location, nextReplyCursor: null }
        : null;
    },
  });
}

export function useWorkflow(projectKey: string | null, staleTime?: number) {
  const { api } = useServices();

  return useQuery({
    queryKey: issueKeys.workflow(projectKey ?? ""),
    queryFn: async () => fetchWorkflow(api, projectKey ?? ""),
    enabled: projectKey !== null,
    staleTime: staleTime ?? 5 * 60_000,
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
