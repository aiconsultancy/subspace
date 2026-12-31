import { cardCallLimit, readDecisionCard } from "@/integrations/refs/cards.ts";
import { collectPages } from "@/lib/api/pages.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type {
  ApprovalTarget,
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

/** Decisions to read at once where each one is a request of its own. */
const detailsAtOnce = 4;

/** An issue can have proposed design decisions even without a required approval policy.
 * The list has no targets, so read each candidate's card, or its detail on an API
 * without `cards`, and recheck its status there. */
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

  const candidates = items.filter(
    (item) => item.status === "proposed" && item.hasChoices,
  );

  const approvals: { identifier: string; target: ApprovalTarget }[] = [];
  let incomplete = more;
  let byCard = cards;

  /** Null when this one cannot be checked, undefined when the answer has no cards. A failed
   * call for cards fails the whole read, so that the approvals of the last one stay. */
  async function readProposal(id: string) {
    if (byCard) return readDecisionCard(api, id);

    try {
      const { choices, ...detail } = await fetchDecision(api, id, signal);

      return detail.id === id
        ? { ...detail, designApproval: choices?.designApproval ?? null }
        : null;
    } catch {
      return null;
    }
  }

  async function readBatch(start: number): Promise<void> {
    signal.throwIfAborted();
    const atOnce = byCard ? cardCallLimit : detailsAtOnce;
    const batch = candidates.slice(start, start + atOnce);

    if (batch.length === 0) return;

    const proposals = await Promise.all(
      batch.map(async ({ id }) => readProposal(id)),
    );

    // Read these again in full, a few at a time.
    if (proposals.includes(undefined)) {
      byCard = false;

      return readBatch(start);
    }

    for (const proposal of proposals) {
      if (!proposal) {
        incomplete = true;
        continue;
      }

      const { identifier, status, designApproval: target } = proposal;

      if (status === "proposed" && target?.issueId === issue)
        approvals.push({ identifier, target });
    }

    return readBatch(start + atOnce);
  }

  await readBatch(0);

  return { approvals, incomplete };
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
