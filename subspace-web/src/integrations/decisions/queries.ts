import {
  infiniteQueryOptions,
  queryOptions,
  useInfiniteQuery,
  useQuery,
} from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";

import {
  fetchDecision,
  fetchDecisionCounts,
  fetchDecisionPage,
  fetchRevisions,
} from "./api.ts";
import { decisionKeys } from "./keys.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { DecisionFilters } from "./types.ts";

/** The log's pages for a set of filters; "Show more" reads the next cursor. */
export function decisionListQuery(api: ApiClient, filters: DecisionFilters) {
  return infiniteQueryOptions({
    queryKey: decisionKeys.list(filters),
    enabled: filters.projectIds?.length !== 0,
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

/** The log's filters for a project's open decisions: its Proposed tab. */
export function openDecisions(project: string): DecisionFilters {
  return {
    status: "proposed",
    project,
    maker: null,
    assignedToMe: false,
    assigneeId: null,
    q: "",
  };
}

/**
 * A project's open decisions, newest first: the pages its Proposed tab has
 * read, as the two share one cached list. `hasNextPage` says there are more.
 */
export function useOpenDecisions(projectKey: string) {
  const { api } = useServices();

  return useInfiniteQuery({
    ...decisionListQuery(api, openDecisions(projectKey)),
    select: ({ pages }) => pages.flatMap(({ items }) => items),
  });
}

export function decisionCountsQuery(api: ApiClient, filters: DecisionFilters) {
  const { status: _status, ...rest } = filters;

  return queryOptions({
    queryKey: decisionKeys.counts(rest),
    enabled: filters.projectIds?.length !== 0,
    queryFn: async () => fetchDecisionCounts(api, filters),
    // The last counts stay on the tabs while new ones load.
    placeholderData: (previous, query) =>
      query?.queryKey[2].projectIds?.join(",") === rest.projectIds?.join(",")
        ? previous
        : undefined,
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

/** One decision by the reference in the address, while `enabled`. */
export function useDecision(reference: string, enabled = true) {
  const { api } = useServices();

  return useQuery({ ...decisionQuery(api, reference), enabled });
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
