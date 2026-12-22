import { collectPages } from "@/lib/api/pages.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type {
  ChangeAnswerBody,
  DecisionFilters,
  DecisionQuery,
  DecisionRevision,
  DecisionStatusBody,
  LogDecisionBody,
  UpdateDecisionBody,
} from "./types.ts";

/** Decisions per page of the log. */
export const decisionPageSize = 50;

/** Revisions per page. */
const revisionPageSize = 50;

/** The query for `GET /decisions/counts`: the filters without status. */
export function countsQuery(filters: DecisionFilters): DecisionQuery {
  const query: DecisionQuery = {};

  if (filters.project !== null) query.project = filters.project;

  if (filters.maker !== null) query.madeByType = filters.maker;

  if (filters.assignedToMe) query.assignedToMe = "true";
  else if (filters.assigneeId !== null) query.assigneeId = filters.assigneeId;

  if (filters.q !== "") query.q = filters.q;

  return query;
}

/** The query for one page of `GET /decisions`; every status sends no `status`. */
export function listQuery(
  filters: DecisionFilters,
  cursor: string | undefined,
): DecisionQuery {
  const query = countsQuery(filters);

  if (filters.status !== null) query.status = [filters.status];

  query.limit = String(decisionPageSize);

  if (cursor !== undefined) query.cursor = cursor;

  return query;
}

export async function fetchDecisionPage(
  api: ApiClient,
  filters: DecisionFilters,
  cursor: string | undefined,
) {
  return api.unwrap(
    api.client.GET("/api/v1/decisions", {
      params: { query: listQuery(filters, cursor) },
    }),
  );
}

export async function fetchDecisionCounts(
  api: ApiClient,
  filters: DecisionFilters,
) {
  return api.unwrap(
    api.client.GET("/api/v1/decisions/counts", {
      params: { query: countsQuery(filters) },
    }),
  );
}

/** One decision by its identifier (`D-00042-PLAT`) or UUID. */
export async function fetchDecision(api: ApiClient, reference: string) {
  return api.unwrap(
    api.client.GET("/api/v1/decisions/{id}", {
      params: { path: { id: reference } },
    }),
  );
}

/** A decision's revisions, oldest first, every page up to the cap. */
export async function fetchRevisions(
  api: ApiClient,
  decisionId: string,
): Promise<readonly DecisionRevision[]> {
  const { items } = await collectPages(
    async (page) =>
      api.unwrap(
        api.client.GET("/api/v1/decisions/{id}/revisions", {
          params: {
            path: { id: decisionId },
            query: page,
          },
        }),
      ),
    { limit: revisionPageSize },
  );

  return items;
}

export async function logDecision(api: ApiClient, body: LogDecisionBody) {
  return api.unwrap(api.client.POST("/api/v1/decisions", { body }));
}

export async function updateDecision(
  api: ApiClient,
  reference: string,
  body: UpdateDecisionBody,
) {
  return api.unwrap(
    api.client.PUT("/api/v1/decisions/{id}", {
      params: { path: { id: reference } },
      body,
    }),
  );
}

export async function changeDecisionStatus(
  api: ApiClient,
  reference: string,
  body: DecisionStatusBody,
) {
  return api.unwrap(
    api.client.PUT("/api/v1/decisions/{id}/status", {
      params: { path: { id: reference } },
      body,
    }),
  );
}

export async function changeAnswer(
  api: ApiClient,
  reference: string,
  body: ChangeAnswerBody,
) {
  return api.unwrap(
    api.client.PUT("/api/v1/decisions/{id}/answer", {
      params: { path: { id: reference } },
      body,
    }),
  );
}
