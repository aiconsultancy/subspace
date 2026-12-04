import {
  infiniteQueryOptions,
  keepPreviousData,
  queryOptions,
  useInfiniteQuery,
  useQuery,
} from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";

import {
  fetchAssignees,
  fetchDecision,
  fetchDecisionCounts,
  fetchDecisionPage,
  fetchMakers,
  fetchRevisions,
} from "./api.ts";
import { decisionKeys } from "./keys.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { DecisionFilters } from "./types.ts";

/** The log's pages for a set of filters; "Show more" reads the next cursor. */
export function decisionListQuery(api: ApiClient, filters: DecisionFilters) {
  return infiniteQueryOptions({
    queryKey: decisionKeys.list(filters),
    queryFn: async ({ pageParam }) =>
      fetchDecisionPage(api, filters, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
}

/**
 * The decisions log. A filter change is a new list: it shows the skeleton
 * until page 1 arrives. Refreshes keep every page already shown.
 */
export function useDecisionList(filters: DecisionFilters) {
  const { api } = useServices();

  return useInfiniteQuery(decisionListQuery(api, filters));
}

export function decisionCountsQuery(api: ApiClient, filters: DecisionFilters) {
  const { status: _status, ...rest } = filters;

  return queryOptions({
    queryKey: decisionKeys.counts(rest),
    queryFn: async () => fetchDecisionCounts(api, filters),
    // The last counts stay on the tabs while new ones load.
    placeholderData: keepPreviousData,
  });
}

/** The status tabs' counts, for the list's filters. */
export function useDecisionCounts(filters: DecisionFilters) {
  const { api } = useServices();

  return useQuery(decisionCountsQuery(api, filters));
}

export function decisionQuery(api: ApiClient, reference: string) {
  return queryOptions({
    queryKey: decisionKeys.detail(reference),
    queryFn: async () => fetchDecision(api, reference),
  });
}

/** One decision by the reference in the address. */
export function useDecision(reference: string) {
  const { api } = useServices();

  return useQuery(decisionQuery(api, reference));
}

/** A decision's revisions (oldest first), once its ID is known. */
export function useDecisionRevisions(decisionId: string | undefined) {
  const { api } = useServices();

  return useQuery({
    queryKey: decisionKeys.revisions(decisionId ?? ""),
    queryFn: async () => fetchRevisions(api, decisionId ?? ""),
    enabled: decisionId !== undefined,
  });
}

/** The people who may be assigned a proposal in a project, while `enabled`. */
export function useAssignees(projectKey: string, enabled: boolean) {
  const { api } = useServices();

  return useQuery({
    queryKey: decisionKeys.assignees(projectKey),
    queryFn: async () => fetchAssignees(api, projectKey),
    enabled,
  });
}

/** People who may be named as a decision's maker, while `enabled`. */
export function useMakers(enabled: boolean) {
  const { api } = useServices();

  return useQuery({
    queryKey: decisionKeys.makers,
    queryFn: async () => fetchMakers(api),
    enabled,
  });
}
