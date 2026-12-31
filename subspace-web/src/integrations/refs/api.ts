import { decisionKeys } from "@/integrations/decisions/keys.ts";
import { decisionQuery } from "@/integrations/decisions/queries.ts";
import { documentQuery } from "@/integrations/documents/queries.ts";
import { issueQuery } from "@/integrations/issues/queries.ts";
import { isApiError } from "@/lib/api/errors.ts";

import {
  readDecisionCard,
  readDocumentCard,
  readIssueCard,
  readPullRequest,
  servesReferenceCards,
} from "./cards.ts";

import type {
  DecisionCard,
  DocumentCard,
  IssueCard,
  RefPerson,
  RefResolver,
  RefTarget,
  ResolvedDecision,
  ResolvedDocument,
  ResolvedIssue,
  ResolvedRef,
} from "./types.ts";
import type { QueryClient } from "@tanstack/react-query";
import type { DecisionDetail } from "@/integrations/decisions/types.ts";
import type { ApiClient } from "@/lib/api/client.ts";

/**
 * Reads keys for tiles. Read-only: one shared call for the keys on the page.
 * A card has less than its record, so it stays with the tiles and never
 * enters the cache of the record's own page.
 */

function person(
  value: { readonly displayName: string; readonly kind: string } | null,
): RefPerson | null {
  return value === null
    ? null
    : { name: value.displayName, agent: value.kind === "agent" };
}

/** The tile's view of an issue. */
export function issueRef(issue: IssueCard): ResolvedIssue {
  const progress = issue.progress;

  return {
    kind: "issue",
    key: issue.identifier,
    title: issue.title,
    archived: issue.archivedAt !== null,
    stateType: issue.state.type,
    stateName: issue.state.name,
    summary: issue.summary,
    parent:
      issue.parent === null
        ? null
        : { key: issue.parent.identifier, title: issue.parent.title },
    tracker:
      issue.type === "tracker" && progress !== null && progress.total > 0
        ? { done: progress.done, total: progress.total }
        : null,
    assignee: person(issue.assignee),
    owner: person(issue.owner),
    activityAt: issue.lastActivityAt,
  };
}

/** The tile's view of a decision: who proposed it, never who decided. */
export function decisionRef(decision: DecisionCard): ResolvedDecision {
  const agentName = decision.madeByAgentName ?? null;

  const proposer =
    person(decision.madeBy ?? null) ??
    (agentName === null || agentName === ""
      ? null
      : { name: agentName, agent: true });

  return {
    kind: "decision",
    key: decision.identifier,
    title: decision.title,
    status: decision.status,
    proposer,
    decidedOn: decision.decidedOn,
  };
}

/** The tile's view of a document. */
export function documentRef(document: DocumentCard): ResolvedDocument {
  return {
    kind: "document",
    key: document.reference,
    title: document.title,
    type: document.type,
    revision: document.revision,
  };
}

/** Errors that mean "not for this reader": the tile stays text and is not retried. */
function isUnresolvable(error: unknown) {
  return (
    isApiError(error) &&
    (error.kind === "notFound" ||
      error.kind === "forbidden" ||
      error.kind === "gone" ||
      error.kind === "invalid")
  );
}

/** For a record's own endpoint. A failed call for cards says nothing about any one of them. */
async function settle<Value>(pending: Promise<Value>): Promise<Value | null> {
  try {
    return await pending;
  } catch (error) {
    if (isUnresolvable(error)) return null;

    throw error;
  }
}

/** Reads a decision in full, through its page's cache entry. */
async function readDecision(
  api: ApiClient,
  queryClient: QueryClient,
  key: string,
) {
  // An activity entry already resolved this identifier via its UUID.
  // Query that entry so expiry, access resets and invalidations still apply.
  const cached = queryClient
    .getQueriesData<DecisionDetail>({ queryKey: decisionKeys.details })
    .find(([, detail]) => detail?.identifier === key)?.[1];

  const reference = queryClient.getQueryState(decisionKeys.detail(key))
    ? key
    : (cached?.id ?? key);

  return queryClient.query(decisionQuery(api, reference));
}

/**
 * Resolves keys through their cards. On an API without cards it reads the
 * records in full, through the queries that their own pages use.
 */
export function apiRefResolver(
  api: ApiClient,
  queryClient: QueryClient,
): RefResolver {
  async function resolve({
    kind,
    key,
  }: RefTarget): Promise<ResolvedRef | null> {
    const cards = servesReferenceCards(queryClient);

    switch (kind) {
      case "issue": {
        const issue: IssueCard | null = await (cards
          ? readIssueCard(api, key)
          : settle(queryClient.query(issueQuery(api, key))));

        return issue === null ? null : issueRef(issue);
      }

      case "decision": {
        const decision: DecisionCard | null = await (cards
          ? readDecisionCard(api, key)
          : settle(readDecision(api, queryClient, key)));

        return decision === null ? null : decisionRef(decision);
      }

      case "document": {
        const document: DocumentCard | null = await (cards
          ? readDocumentCard(api, key)
          : settle(queryClient.query(documentQuery(api, key))));

        return document === null ? null : documentRef(document);
      }

      case "pullRequest": {
        const pull = await readPullRequest(api, key);

        return pull === null ? null : { ...pull, kind, key };
      }
    }
  }

  return resolve;
}
