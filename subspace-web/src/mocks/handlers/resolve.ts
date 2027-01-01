/** `POST /resolve`: the cards that tiles show. The mock holds no chat uploads. */
import { HttpResponse, http } from "msw";

import { isRecord } from "@/lib/is-record.ts";
import { isRefKey } from "@/lib/refs/ref-pattern.ts";
import { pullRequestCards } from "@/mocks/fixtures/pull-requests.ts";
import { mockRoute, problem } from "@/mocks/http.ts";

import { findReadable, toDetail } from "./decisions-store.ts";
import {
  detail as documentDetail,
  readableIssueDocument,
} from "./documents.ts";
import { detailOf } from "./issues-shapes.ts";
import { findIssue } from "./issues-store.ts";

import type { components } from "@/lib/api/generated/schema.d.ts";

type Schemas = components["schemas"];

type ReferenceCard = Schemas["ReferenceCards"]["items"][number];

type Content =
  | Schemas["DecisionCard"]
  | Schemas["DocumentCard"]
  | Schemas["IssueCard"]
  | Schemas["PullRequestCard"]
  | null;

type Person = Schemas["ReferenceCardPerson"] | null;

type Member = Schemas["ReferenceCardMember"] | null;

/** An identifier, or an ID: those of the fixtures are shorter than a UUID. */
const decisionKey = /^D-\d{5,10}-[A-Z][A-Z0-9]{1,9}$|^[\dA-F]{8}-[\dA-F-]+$/iu;

const documentKey = /^[A-Z][A-Z0-9]{1,9}-DOC-[1-9]\d*$/iu;
const issueKey = /^[A-Z][A-Z0-9]{1,9}-[1-9]\d*$/iu;

function isReference(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.length <= 160;
}

const statusOf = (card: Content) => (card === null ? "missing" : "available");

function person(from: Person | undefined): Person {
  return from ? { displayName: from.displayName, kind: from.kind } : null;
}

function member(from: Schemas["Person"] | null): Member {
  if (!from) return null;
  const { userId, displayName, isFormerMember, kind, agent } = from;

  return {
    userId,
    displayName,
    isFormerMember,
    kind,
    agent: agent && { rank: agent.rank },
  };
}

function issueCard(reference: string): Schemas["IssueCard"] | null {
  const issue = findIssue(reference);

  if (!issue) return null;
  const detail = detailOf(issue);

  const { identifier, type, title, summary, archivedAt, lastActivityAt } =
    detail;

  const { state, parent, progress, lastActivity } = detail;

  const {
    priority,
    dueDate,
    readyForAgents,
    pullRequestSummary: pulls,
  } = detail;

  return {
    identifier,
    type,
    title,
    summary,
    archivedAt,
    lastActivityAt,
    state: { type: state.type, name: state.name },
    parent: parent && { identifier: parent.identifier, title: parent.title },
    progress: progress && { total: progress.total, done: progress.done },
    assignee: member(detail.assignee),
    owner: member(detail.owner),
    priority,
    dueDate,
    readyForAgents,
    pullRequestSummary: pulls && {
      total: pulls.total,
      open: pulls.open,
      closed: pulls.closed,
      merged: pulls.merged,
      closingPending: pulls.closingPending,
      lastObservedAt: pulls.lastObservedAt,
    },
    lastActivity: lastActivity && {
      kind: lastActivity.kind,
      occurredAt: lastActivity.occurredAt,
      actor: {
        type: lastActivity.actor.type,
        person: member(lastActivity.actor.person),
        label: lastActivity.actor.label,
      },
    },
  };
}

function decisionCard(reference: string): Schemas["DecisionCard"] | null {
  const record = findReadable(reference);

  if (!record) return null;

  const { identifier, title, status, version, decidedOn, ...detail } =
    toDetail(record);

  const target = detail.choices?.designApproval;

  return {
    identifier,
    title,
    status,
    version,
    decidedOn,
    madeBy: person(detail.madeBy),
    madeByAgentName: detail.madeByAgentName ?? null,
    designApproval: target
      ? {
          issueId: target.issueId,
          documentId: target.documentId,
          documentRevision: target.documentRevision,
        }
      : null,
  };
}

function documentCard(reference: string): Schemas["DocumentCard"] | null {
  const found = readableIssueDocument(reference);

  if (!found) return null;
  const { type, title, revision } = documentDetail(found);

  return { reference: found.reference, type, title, revision };
}

function pullRequestCard(reference: string) {
  return (
    pullRequestCards.find(
      ({ repository, number }) =>
        `${repository}#${number}`.toLowerCase() === reference.toLowerCase(),
    ) ?? null
  );
}

/** The card for one reference, for the persona. */
export function resolve(reference: string): ReferenceCard {
  if (isRefKey("pullRequest", reference)) {
    const pullRequest = pullRequestCard(reference);

    return {
      reference,
      kind: "pullRequest",
      status: statusOf(pullRequest),
      pullRequest,
    };
  }

  if (decisionKey.test(reference)) {
    const decision = decisionCard(reference);

    return {
      reference,
      kind: "decision",
      status: statusOf(decision),
      decision,
    };
  }

  if (documentKey.test(reference)) {
    const document = documentCard(reference);

    return {
      reference,
      kind: "document",
      status: statusOf(document),
      document,
    };
  }

  if (issueKey.test(reference)) {
    const issue = issueCard(reference);

    return { reference, kind: "issue", status: statusOf(issue), issue };
  }

  return { reference, kind: "chatUpload", status: "missing", upload: null };
}

export const handlers = [
  http.post(
    "*/api/v1/resolve",
    mockRoute(async ({ request }) => {
      const body: unknown = await request.json();
      const references = isRecord(body) ? body["references"] : undefined;

      if (
        !Array.isArray(references) ||
        references.length === 0 ||
        references.length > 50 ||
        !references.every((reference) => isReference(reference))
      )
        return problem(400, "Give 1 to 50 references.");

      return HttpResponse.json({
        items: references.map((reference) => resolve(reference)),
      });
    }),
  ),
];
