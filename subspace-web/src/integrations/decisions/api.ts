import type { ApiClient } from "@/lib/api/client.ts";
import type {
  DecisionFilters,
  DecisionQuery,
  DecisionRevision,
  DecisionStatusBody,
  LogDecisionBody,
  UpdateDecisionBody,
  UserChoice,
} from "./types.ts";

/** Decisions per page of the log. */
export const decisionPageSize = 50;

/** Revisions per page, and the most pages History reads. */
export const revisionPageSize = 50;
export const revisionPageLimit = 4;

/** The query for `GET /decisions/counts`: the filters without status. */
export function countsQuery(filters: DecisionFilters): DecisionQuery {
  const query: DecisionQuery = {};

  if (filters.project !== null) query.project = filters.project;

  if (filters.maker !== null) query.madeByType = filters.maker;

  if (filters.assignedToMe) query.assignedToMe = "true";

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

async function collectRevisions(
  api: ApiClient,
  decisionId: string,
  cursor: string | undefined,
  found: readonly DecisionRevision[],
  pages: number,
): Promise<readonly DecisionRevision[]> {
  const query: { limit: string; cursor?: string } = {
    limit: String(revisionPageSize),
  };

  if (cursor !== undefined) query.cursor = cursor;

  const page = await api.unwrap(
    api.client.GET("/api/v1/decisions/{id}/revisions", {
      params: { path: { id: decisionId }, query },
    }),
  );

  const all = [...found, ...page.items];

  return page.nextCursor === null || pages + 1 >= revisionPageLimit
    ? all
    : collectRevisions(api, decisionId, page.nextCursor, all, pages + 1);
}

/** A decision's revisions, oldest first, up to four pages. */
export async function fetchRevisions(api: ApiClient, decisionId: string) {
  return collectRevisions(api, decisionId, undefined, [], 0);
}

/** People only: the API lists agents too, and has no filter for kind. */
function humans(items: readonly UserChoice[]) {
  return items.filter((person) => person.kind === "human");
}

/** The people who may be assigned a proposal in a project. */
export async function fetchAssignees(api: ApiClient, projectKey: string) {
  const page = await api.unwrap(
    api.client.GET("/api/v1/users", {
      params: {
        query: { project: projectKey, decisionAssignees: "true", limit: "200" },
      },
    }),
  );

  return humans(page.items);
}

/** People who can be named as a decision's maker. */
export async function fetchMakers(api: ApiClient) {
  const page = await api.unwrap(
    api.client.GET("/api/v1/users", { params: { query: { limit: "200" } } }),
  );

  return humans(page.items);
}

/** An issue by its key, to link it to a decision. */
export async function fetchIssue(api: ApiClient, key: string) {
  return api.unwrap(
    api.client.GET("/api/v1/issues/{reference}", {
      params: { path: { reference: key } },
    }),
  );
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
