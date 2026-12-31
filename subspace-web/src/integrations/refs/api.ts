import { decisionKeys } from "@/integrations/decisions/keys.ts";
import { decisionQuery } from "@/integrations/decisions/queries.ts";
import { documentQuery } from "@/integrations/documents/queries.ts";
import { issueQuery } from "@/integrations/issues/queries.ts";
import { isApiError } from "@/lib/api/errors.ts";

import { readPullRequest } from "./pull-requests.ts";

import type {
  DecisionDetail,
  IssueDetail,
  RefPerson,
  RefResolver,
  RefTarget,
  ResolvedDecision,
  ResolvedDocument,
  ResolvedIssue,
  ResolvedRef,
} from "./types.ts";
import type { QueryClient } from "@tanstack/react-query";
import type { IssueDocument } from "@/integrations/documents/types.ts";
import type { ApiClient } from "@/lib/api/client.ts";

/**
 * Reads keys for tiles. Read-only: one `GET` per issue, decision or
 * document, by the key itself, through the record's own query, and one
 * shared call for the pull requests on the page.
 */

function person(
  value: { readonly displayName: string; readonly kind: string } | null,
): RefPerson | null {
  return value === null
    ? null
    : { name: value.displayName, agent: value.kind === "agent" };
}

/** The tile's view of an issue. */
export function issueRef(issue: IssueDetail): ResolvedIssue {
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
export function decisionRef(decision: DecisionDetail): ResolvedDecision {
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
export function documentRef(document: IssueDocument): ResolvedDocument {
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

async function settle<Value>(pending: Promise<Value>): Promise<Value | null> {
  try {
    return await pending;
  } catch (error) {
    if (isUnresolvable(error)) return null;

    throw error;
  }
}

/**
 * Resolves keys through each record's own query (issues, decisions,
 * documents), so a tile and the record's page share one cache entry.
 */
export function apiRefResolver(
  api: ApiClient,
  queryClient: QueryClient,
): RefResolver {
  async function resolve(target: RefTarget): Promise<ResolvedRef | null> {
    const { kind, key } = target;

    switch (kind) {
      case "issue": {
        const issue = await settle(queryClient.query(issueQuery(api, key)));

        return issue === null ? null : issueRef(issue);
      }

      case "decision": {
        // An activity entry already resolved this identifier via its UUID.
        // Query that entry so expiry, access resets and invalidations still apply.
        const cached = queryClient
          .getQueriesData<DecisionDetail>({ queryKey: decisionKeys.details })
          .find(([, detail]) => detail?.identifier === key)?.[1];

        const reference = queryClient.getQueryState(decisionKeys.detail(key))
          ? key
          : (cached?.id ?? key);

        const decision = await settle(
          queryClient.query(decisionQuery(api, reference)),
        );

        return decision === null ? null : decisionRef(decision);
      }

      case "document": {
        const document = await settle(
          queryClient.query(documentQuery(api, key)),
        );

        return document === null ? null : documentRef(document);
      }

      case "pullRequest": {
        const pull = await settle(readPullRequest(api, key));

        return pull === null ? null : { ...pull, kind, key };
      }
    }
  }

  return resolve;
}
