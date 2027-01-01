import { readDecisionCard, readDetail } from "@/integrations/refs/cards.ts";
import { isApiError } from "@/lib/api/errors.ts";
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

  if (filters.projectIds) query.projectIds = filters.projectIds;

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
  return readDecisionPage(api, listQuery(filters, cursor));
}

async function readDecisionPage(
  api: ApiClient,
  query: DecisionQuery,
  signal?: AbortSignal,
) {
  return api.unwrap(
    api.client.GET("/api/v1/decisions", {
      params: { query },
      signal: signal ?? null,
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
export async function fetchDecision(
  api: ApiClient,
  reference: string,
  signal?: AbortSignal,
) {
  return api.unwrap(
    api.client.GET("/api/v1/decisions/{id}", {
      params: { path: { id: reference } },
      signal: signal ?? null,
    }),
  );
}

/** What a decision's card says, from its detail: null when the person cannot open it. */
async function readInFull(api: ApiClient, id: string, signal: AbortSignal) {
  try {
    const { choices, ...detail } = await fetchDecision(api, id, signal);

    return detail.id === id
      ? { ...detail, designApproval: choices?.designApproval ?? null }
      : null;
  } catch (error) {
    if (isApiError(error, "notFound") || isApiError(error, "forbidden"))
      return null;

    throw error;
  }
}

/** An issue can have proposed design decisions even without a required approval policy.
 * The list has no targets, so read each candidate's card and recheck its status there.
 * Read those without one in full: all of them on an API without `cards`. Any other failure
 * fails the whole check, so that the approvals of the last one stay. */
export async function fetchDesignProposals(
  api: ApiClient,
  issue: string,
  signal: AbortSignal,
  cards: boolean,
) {
  const { items, more } = await collectPages(
    async (page) =>
      readDecisionPage(api, { ...page, issue, status: ["proposed"] }, signal),
    { limit: decisionPageSize },
  );

  const failure = new AbortController();
  const ended = AbortSignal.any([signal, failure.signal]);

  const proposals = await Promise.all(
    items
      .filter((item) => item.status === "proposed" && item.hasChoices)
      .map(async ({ id }) => {
        try {
          const card = cards ? await readDecisionCard(api, id) : undefined;

          return card === undefined
            ? await readDetail(api, async () => {
                ended.throwIfAborted();

                return readInFull(api, id, ended);
              })
            : card;
        } catch (error) {
          // The reads that are left would only keep the page's tiles waiting.
          failure.abort();
          throw error;
        }
      }),
  );

  const approvals = proposals.flatMap((proposal) => {
    const target = proposal?.designApproval;

    return proposal?.status === "proposed" && target?.issueId === issue
      ? [{ identifier: proposal.identifier, target }]
      : [];
  });

  return { approvals, incomplete: more || proposals.includes(null) };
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
