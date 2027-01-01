import { Effect, Schema } from "effect";
import { pullRequestFields } from "./github";
import { AgentRank, type Member } from "./identity";
import { Version } from "./initiative-contract";
import { chatUploadCard, chatUploadId } from "./media";
import { ChatUpload } from "./media-contract";
import { parsePullRequestReference } from "./project-repositories";
import { StateType } from "./projects";
import { decisionStatuses, reviewKinds } from "./schema";
import { decisionIdentifierPattern } from "./stores/decision-reads/contract";
import { PullReview } from "./stores/pull-reviews";
import { DesignTarget, readReferenceCards } from "./stores/reference-cards/read";
import { DateOnly, isUuid, NullableString, Priority, Timestamp, Uuid } from "./validation";

export const ResolveInput = Schema.Struct({
  references: Schema.Array(Schema.String.check(Schema.isMaxLength(160))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(50),
  ),
});

const CardMember = Schema.NullOr(
  Schema.Struct({
    userId: Uuid,
    displayName: Schema.String,
    isFormerMember: Schema.Boolean,
    kind: Schema.Literals(["human", "agent"]),
    agent: Schema.NullOr(Schema.Struct({ rank: AgentRank })),
  }).annotate({ identifier: "ReferenceCardMember" }),
);

const CardPerson = Schema.NullOr(
  Schema.Struct({
    displayName: Schema.String,
    kind: Schema.Literals(["human", "agent"]),
  }).annotate({ identifier: "ReferenceCardPerson" }),
);

// The fields of these cards have the names and values that the record's own endpoint gives them,
// but `progress` is for trackers only: it is null for an issue, even one with sub-issues.
const IssueCard = Schema.Struct({
  identifier: Schema.String,
  type: Schema.Literals(["issue", "tracker"]),
  title: Schema.String,
  summary: NullableString,
  state: Schema.Struct({ type: StateType, name: Schema.String }),
  archivedAt: Schema.NullOr(Timestamp),
  lastActivityAt: Timestamp,
  parent: Schema.NullOr(Schema.Struct({ identifier: Schema.String, title: Schema.String })),
  progress: Schema.NullOr(Schema.Struct({ total: Schema.Int, done: Schema.Int })),
  assignee: CardMember,
  owner: CardMember,
  priority: Priority,
  dueDate: Schema.NullOr(DateOnly),
  readyForAgents: Schema.Boolean,
  /** Without `checksState`, which is always null. */
  pullRequestSummary: Schema.NullOr(
    Schema.Struct({
      total: Schema.Int,
      open: Schema.Int,
      closed: Schema.Int,
      merged: Schema.Int,
      closingPending: Schema.Int,
      lastObservedAt: Timestamp,
    }),
  ),
  lastActivity: Schema.NullOr(
    Schema.Struct({
      kind: Schema.String,
      occurredAt: Timestamp,
      actor: Schema.Struct({
        type: Schema.Literals(["human", "agent", "integration"]),
        person: CardMember,
        label: NullableString,
      }),
    }),
  ),
}).annotate({ identifier: "IssueCard" });

const DecisionCard = Schema.Struct({
  identifier: Schema.String,
  title: Schema.String,
  status: Schema.Literals(decisionStatuses),
  version: Version,
  decidedOn: DateOnly,
  madeBy: CardPerson,
  madeByAgentName: NullableString,
  designApproval: Schema.NullOr(DesignTarget),
}).annotate({ identifier: "DecisionCard" });

const DocumentCard = Schema.Struct({
  reference: Schema.String,
  title: Schema.String,
  type: Schema.Literals(reviewKinds),
  revision: Schema.Int,
}).annotate({ identifier: "DocumentCard" });

const PullRequestCard = Schema.Struct({
  repository: Schema.String,
  ...pullRequestFields,
  review: PullReview,
}).annotate({ identifier: "PullRequestCard" });

const reference = Schema.String;
const status = Schema.Literals(["available", "missing"]);

export const ReferenceCards = Schema.Struct({
  items: Schema.Array(
    Schema.Union([
      Schema.Struct({
        reference,
        kind: Schema.Literal("chatUpload"),
        status: Schema.Literals(["available", "expired", "missing"]),
        upload: Schema.NullOr(ChatUpload),
      }),
      Schema.Struct({
        reference,
        kind: Schema.Literal("pullRequest"),
        status,
        pullRequest: Schema.NullOr(PullRequestCard),
      }),
      Schema.Struct({
        reference,
        kind: Schema.Literal("issue"),
        status,
        issue: Schema.NullOr(IssueCard),
      }),
      Schema.Struct({
        reference,
        kind: Schema.Literal("decision"),
        status,
        decision: Schema.NullOr(DecisionCard),
      }),
      Schema.Struct({
        reference,
        kind: Schema.Literal("document"),
        status,
        document: Schema.NullOr(DocumentCard),
      }),
    ]),
  ),
}).annotate({ identifier: "ReferenceCards" });

const issueIdentifier = /^[a-z][a-z0-9]{1,9}-[1-9][0-9]{0,9}$/i;
const documentReference = /^[a-z][a-z0-9]{1,9}-doc-[1-9][0-9]{0,9}$/i;

/** What a reference names, with its key in the stored case. Text of no other kind is read as a chat upload. */
function parseReference(reference: string) {
  const pull = parsePullRequestReference(reference);
  if (pull)
    return {
      reference,
      kind: "pullRequest",
      key: `${pull.repository}#${pull.number}`,
      pull,
    } as const;
  if (isUuid(reference))
    return { reference, kind: "decisionId", key: reference.toLowerCase() } as const;
  const key = reference.toUpperCase();
  if (decisionIdentifierPattern.test(reference))
    return { reference, kind: "decision", key } as const;
  if (documentReference.test(reference)) return { reference, kind: "document", key } as const;
  if (issueIdentifier.test(reference)) return { reference, kind: "issue", key } as const;
  return { reference, kind: "chatUpload", key: chatUploadId(reference) } as const;
}

const statusOf = (card: object | null) => (card ? ("available" as const) : ("missing" as const));

/** One card per reference, in order. */
export const resolveReferences = (member: Member, refs: readonly string[]) =>
  Effect.gen(function* () {
    const parsed = refs.map(parseReference);
    const keys = (kind: (typeof parsed)[number]["kind"]) => [
      ...new Set(parsed.flatMap((entry) => (entry.kind === kind && entry.key ? [entry.key] : []))),
    ];
    const cards = yield* readReferenceCards(member, {
      issues: keys("issue"),
      decisions: keys("decision"),
      decisionIds: keys("decisionId"),
      documents: keys("document"),
      uploads: keys("chatUpload"),
      pulls: parsed.flatMap((entry) => (entry.kind === "pullRequest" ? [entry.pull] : [])),
    });
    const items = parsed.map(({ reference, kind, key }) => {
      switch (kind) {
        case "pullRequest": {
          const pullRequest = cards.pulls.get(key) ?? null;
          return { reference, kind, status: statusOf(pullRequest), pullRequest };
        }
        case "issue": {
          const issue = cards.issues.get(key) ?? null;
          return { reference, kind, status: statusOf(issue), issue };
        }
        case "decision":
        case "decisionId": {
          const decision = cards.decisions.get(key) ?? null;
          return { reference, kind: "decision" as const, status: statusOf(decision), decision };
        }
        case "document": {
          const document = cards.documents.get(key) ?? null;
          return { reference, kind, status: statusOf(document), document };
        }
        case "chatUpload":
          return { reference, kind, ...chatUploadCard(key ? cards.uploads.get(key) : undefined) };
      }
    });
    return { items };
  });
