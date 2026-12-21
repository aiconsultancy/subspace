import { ApprovalProgress } from "./human-approval-rules";
import { Effect, Schema, SchemaGetter } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { ChatAnswerSource, ChoiceResolutionFields, DecisionChoices } from "./decision-choices";
import {
  AnswerChange,
  AnswerHistory,
  AnswerNotes,
  ApprovalRuleVersion,
  DecisionMember,
} from "./decision-answer-contract";
import { AnswerProvenance, withoutQuotedEvidence } from "./decision-provenance";
import { onBackend } from "./db/selected";
import { sqliteReadSnapshot } from "./db/sqlite";
import { AgentRank, CurrentMember, type Member } from "./identity";
import { Version } from "./initiative-contract";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors } from "./problems";
import { decisionStatuses, evidenceKinds } from "./schema";
import {
  decisionDto,
  decisionIdentifierPattern,
  type RevisionItem,
  withMadeBy,
} from "./stores/decision-reads/contract";
import {
  countDecisionsPostgres,
  getDecisionPostgres,
  getRevisionPostgres,
  listDecisionsPostgres,
  listRevisionsPostgres,
} from "./stores/decision-reads/postgres";
import {
  countDecisionsSqlite,
  getDecisionSqlite,
  getRevisionSqlite,
  listDecisionsSqlite,
  listRevisionsSqlite,
} from "./stores/decision-reads/sqlite";
import type { EarlierApproval } from "./stores/decision-writes/contract";
import {
  type CallerAnswerRoute,
  changeDecisionWith,
  type DecisionChangeArgs,
} from "./stores/decision-writes/policy";
import { createDecisionWith, queueDocumentApprovalWith } from "./stores/decision-writes/creation";
import { supersedePendingApprovalsWith } from "./stores/decision-writes/supersession";
import { changeAnswerWith } from "./stores/decision-writes/change-answer";
import type { AnswerChangeItem } from "./stores/decision-reads/answer-history";
import { decisionWritesPostgres } from "./stores/decision-writes/postgres";
import {
  changeDecisionSqlite,
  changeAnswerSqlite,
  createDecisionSqlite,
  queueDocumentApprovalSqlite,
  supersedePendingApprovalsSqlite,
} from "./stores/decision-writes/sqlite";
import {
  requireServiceProject,
  serviceDecisionQuery,
  serviceDecisionVisible,
} from "./service-identity";
import {
  DateOnly,
  Line,
  NullableString,
  PageQuery,
  Paragraph,
  Ref,
  Slug,
  Timestamp,
  Uuid,
  pageOf,
} from "./validation";

export { decisionDto, withMadeBy };

const DecisionIdentifier = Schema.String.check(Schema.isPattern(decisionIdentifierPattern));
export const DecisionRef = Schema.Union([Uuid, DecisionIdentifier]);
const Status = Schema.Literals(decisionStatuses);
const Maker = Schema.Literals(["human", "agent"]);
const Evidence = Schema.Literals(evidenceKinds);
const DecisionIssue = Schema.Struct({ id: Uuid, identifier: Ref, title: Line(200) });
const Provenance = Schema.Struct({
  madeByType: Maker,
  madeByUserId: Schema.NullOr(Uuid),
  madeByAgentName: NullableString,
  madeByAgentRank: Schema.NullOr(AgentRank),
  madeByAgentModel: NullableString,
  evidenceKind: Schema.NullOr(Evidence),
  evidenceReference: NullableString,
  evidenceExcerpt: NullableString,
}).annotate({ identifier: "DecisionProvenance" });
const DecisionSummary = Schema.Struct({
  id: Uuid,
  identifier: DecisionIdentifier,
  title: Line(200),
  status: Status,
});
const Decision = Schema.Struct({
  id: Uuid,
  identifier: DecisionIdentifier,
  title: Line(200),
  status: Status,
  requiredApprover: Schema.optional(Schema.NullOr(DecisionMember)),
  hasChoices: Schema.optional(Schema.Boolean),
  canAnswer: Schema.Boolean,
  canChangeAnswer: Schema.Boolean,
  canReassign: Schema.optional(Schema.Boolean),
  canWithdraw: Schema.optional(Schema.Boolean),
  assigneeId: Schema.optional(Schema.NullOr(Uuid)),
  assignee: Schema.optional(Schema.NullOr(DecisionMember)),
  primaryIssueId: Schema.optional(Schema.NullOr(Uuid)),
  customAnswer: Schema.optional(NullableString),
  answerNotes: NullableString,
  answerProvenance: Schema.optional(Schema.NullOr(AnswerProvenance)),
  decidedOn: DateOnly,
  projectId: Uuid,
  projectKey: Ref,
  project: Schema.Struct({ id: Uuid, name: Line(120), archived: Schema.Boolean }),
  supersedesId: Schema.NullOr(Uuid),
  supersededById: Schema.NullOr(Uuid),
  supersedes: Schema.NullOr(DecisionSummary),
  supersededBy: Schema.NullOr(DecisionSummary),
  issues: Schema.Struct({ items: Schema.Array(DecisionIssue), count: Schema.Int }),
  tags: Schema.Array(Schema.String),
  ...Provenance.fields,
  madeBy: Schema.NullOr(DecisionMember),
  recordedByUserId: Uuid,
  recordedBy: DecisionMember,
  version: Version,
  revisionNumber: Version,
  createdAt: Timestamp,
  updatedAt: Timestamp,
}).annotate({ identifier: "Decision" });
const DecisionSnapshot = Schema.Struct({
  decision: Schema.String,
  context: Schema.String,
  why: Schema.String,
  implications: Schema.String,
  alternatives: Schema.String,
  choices: Schema.optional(Schema.NullOr(DecisionChoices)),
  approvalProgress: Schema.optional(Schema.NullOr(ApprovalProgress)),
  selectedOptionId: Schema.optional(Schema.NullOr(Schema.String)),
  chatExpiresAt: Schema.optional(Schema.NullOr(Timestamp)),
  chatAnswerSource: Schema.optional(Schema.NullOr(ChatAnswerSource)),
  recorderIrcAccount: Schema.optional(NullableString),
  acceptedAt: Schema.NullOr(Timestamp),
  acceptedByUserId: Schema.NullOr(Uuid),
  rejectedAt: Schema.NullOr(Timestamp),
  rejectedByUserId: Schema.NullOr(Uuid),
  withdrawnAt: Schema.optional(Schema.NullOr(Timestamp)),
  withdrawnByUserId: Schema.optional(Schema.NullOr(Uuid)),
  withdrawalReason: Schema.optional(NullableString),
  provenance: Provenance,
  ...Decision.fields,
});
const Detail = Schema.Struct({
  ...DecisionSnapshot.fields,
  answerChanges: AnswerHistory,
}).annotate({ identifier: "DecisionDetail" });
const filterText = Schema.optional(Schema.String.check(Schema.isPattern(/^[^\0]*$/u)));
const queryStatus = Schema.String.pipe(
  Schema.decodeTo(Status, {
    decode: SchemaGetter.transform(
      (text: string) => text.trim().toLowerCase() as typeof Status.Type,
    ),
    encode: SchemaGetter.transform((status: typeof Status.Type) => status),
  }),
);
const queryMaker = Schema.String.pipe(
  Schema.decodeTo(Maker, {
    decode: SchemaGetter.transform(
      (text: string) => text.trim().toLowerCase() as typeof Maker.Type,
    ),
    encode: SchemaGetter.transform((maker: typeof Maker.Type) => maker),
  }),
);
export const Query = Schema.Struct({
  ...PageQuery,
  issue: filterText,
  assigneeId: Schema.optional(Uuid),
  assignedToMe: Schema.optional(Schema.Literal("true")),
  project: filterText,
  status: Schema.optional(Schema.Array(queryStatus)),
  madeByType: Schema.optional(queryMaker),
  tag: filterText,
  q: filterText,
});
const { status: _status, limit: _limit, cursor: _cursor, ...countFilters } = Query.fields;
export const CountQuery = Schema.Struct(countFilters);
const DecisionCounts = Schema.Struct({
  proposed: Schema.Int,
  accepted: Schema.Int,
  rejected: Schema.Int,
  superseded: Schema.Int,
  withdrawn: Schema.Int,
  total: Schema.Int,
}).annotate({ identifier: "DecisionCounts" });
export const NewDecision = Schema.Struct({
  projectId: Uuid,
  title: Line(200),
  decidedOn: DateOnly,
  decision: Paragraph(50_000).check(Schema.isPattern(/\S/u)),
  context: Schema.optional(Paragraph(50_000)),
  why: Schema.optional(Paragraph(50_000)),
  implications: Schema.optional(Paragraph(50_000)),
  alternatives: Schema.optional(Paragraph(50_000)),
  choices: Schema.optional(DecisionChoices),
  chatAnswerWindowMinutes: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60 })),
  ),
  status: Schema.optional(Schema.Literals(["proposed", "accepted", "rejected"])),
  tags: Schema.optional(
    Schema.Array(Slug.check(Schema.isMaxLength(40))).check(Schema.isMaxLength(20)),
  ),
  issueIds: Schema.optional(Schema.Array(Uuid).check(Schema.isMaxLength(100))),
  primaryIssueId: Schema.optional(Uuid),
  assigneeId: Schema.optional(Schema.NullOr(Uuid)),
  supersedesId: Schema.optional(Schema.NullOr(Uuid)),
  madeByType: Schema.optional(Maker),
  madeByUserId: Schema.optional(Schema.NullOr(Uuid)),
  madeByAgentName: Schema.optional(Schema.NullOr(Line(200))),
  madeByAgentRank: Schema.optional(Schema.NullOr(AgentRank)),
  madeByAgentModel: Schema.optional(Schema.NullOr(Line(100))),
  evidenceKind: Schema.optional(Schema.NullOr(Evidence)),
  evidenceReference: Schema.optional(Schema.NullOr(Paragraph(2000))),
  evidenceExcerpt: Schema.optional(Schema.NullOr(Paragraph(4000))),
});

export const DecisionEdit = Schema.Struct({
  title: Schema.optional(NewDecision.fields.title),
  decidedOn: Schema.optional(DateOnly),
  decision: Schema.optional(NewDecision.fields.decision),
  context: NewDecision.fields.context,
  why: NewDecision.fields.why,
  implications: NewDecision.fields.implications,
  alternatives: NewDecision.fields.alternatives,
  choices: NewDecision.fields.choices,
  chatAnswerWindowMinutes: NewDecision.fields.chatAnswerWindowMinutes,
  tags: NewDecision.fields.tags,
  issueIds: NewDecision.fields.issueIds,
  primaryIssueId: NewDecision.fields.primaryIssueId,
  assigneeId: NewDecision.fields.assigneeId,
  supersedesId: NewDecision.fields.supersedesId,
  version: Schema.optional(Version),
});
export const StatusChange = Schema.Struct({
  status: Schema.Literals(["accepted", "rejected", "withdrawn"]),
  withdrawalReason: Schema.optional(Paragraph(2000)),
  ...ChoiceResolutionFields,
  approvalRuleVersion: ApprovalRuleVersion,
  answerNotes: AnswerNotes,
  version: Schema.optional(Version),
});
const RevisionMetadata = Schema.Struct({
  id: Uuid,
  number: Version,
  savedAt: Timestamp,
  savedBy: DecisionMember,
  changedFields: Schema.Array(Schema.String),
});
const RevisionDetail = Schema.Struct({
  revision: RevisionMetadata,
  snapshot: DecisionSnapshot,
  currentVersion: Version,
  currentRevisionNumber: Version,
  previousRevisionId: Schema.NullOr(Uuid),
  nextRevisionId: Schema.NullOr(Uuid),
});

const postgresReadSnapshot = {
  isolationLevel: "repeatable read",
  accessMode: "read only",
} as const;

export function getDecision(member: Member, reference: string) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) => getDecisionPostgres(tx, member, reference), postgresReadSnapshot),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(db.transaction((tx) => getDecisionSqlite(tx, member, reference))),
  });
}

export const listDecisions = (member: Member, query: typeof Query.Type) =>
  onBackend({
    postgres: (db) =>
      listDecisionsPostgres(
        db,
        member,
        query.assignedToMe ? { ...query, assigneeId: member.id } : query,
      ),
    sqlite: ({ db }) =>
      listDecisionsSqlite(
        db,
        member,
        query.assignedToMe ? { ...query, assigneeId: member.id } : query,
      ),
  });

/**
 * A decision as the general MCP decision reads return it: without the person's private response,
 * their answer comment and the answer evidence that can quote it. The recording officer reads both
 * with `subspace_get_recorded_decision_response`.
 */
export function withoutPrivateResponse<
  T extends {
    customAnswer?: unknown;
    answerNotes: unknown;
    answerProvenance?: AnswerProvenance | null;
    answerChanges?: readonly AnswerChangeItem[];
  },
>({
  customAnswer: _custom,
  answerNotes: _answerNotes,
  answerProvenance,
  answerChanges,
  ...visible
}: T) {
  return {
    ...visible,
    ...(answerChanges && {
      answerChanges: answerChanges.map((change) => {
        const { customAnswer: _fromCustom, answerNotes: _from, ...from } = change.from;
        const { customAnswer: _toCustom, answerNotes: _to, ...to } = change.to;
        return { ...change, from, to };
      }),
    }),
    answerProvenance: answerProvenance && withoutQuotedEvidence(answerProvenance),
  };
}

export const countDecisions = (member: Member, query: typeof CountQuery.Type) =>
  onBackend({
    postgres: (db) =>
      countDecisionsPostgres(
        db,
        member,
        query.assignedToMe ? { ...query, assigneeId: member.id } : query,
      ),
    sqlite: ({ db }) =>
      countDecisionsSqlite(
        db,
        member,
        query.assignedToMe ? { ...query, assigneeId: member.id } : query,
      ),
  });

export const createDecision = (member: Member, input: typeof NewDecision.Type) =>
  onBackend({
    postgres: (db) =>
      db.transaction((tx) => createDecisionWith(decisionWritesPostgres(tx, member), member, input)),
    sqlite: (activity) => createDecisionSqlite(activity, member, input),
  });

export function queueDocumentApproval(
  member: Member,
  projectId: string,
  document: {
    id: string;
    issueId: string;
    reference: string;
    type: string;
    currentRevision: number;
  },
) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        queueDocumentApprovalWith(decisionWritesPostgres(tx, member), member, projectId, document),
      ),
    sqlite: (activity) =>
      activity.withIssueActivity((tx, append) =>
        queueDocumentApprovalSqlite(
          tx,
          member,
          append,
          activity.publishAfterCommit,
          projectId,
          document,
        ),
      ),
  });
}

export function supersedePendingApprovals(
  member: Member,
  projectId: string,
  issueIds: readonly string[],
  older?: EarlierApproval,
  replacementId: string | null = null,
) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const store = decisionWritesPostgres(tx, member);
          yield* store.lockIssues();
          yield* supersedePendingApprovalsWith(
            store,
            member,
            projectId,
            issueIds,
            older,
            replacementId,
          );
        }),
      ),
    sqlite: (activity) =>
      activity.withIssueActivity((tx, append) =>
        supersedePendingApprovalsSqlite(
          tx,
          member,
          append,
          activity.publishAfterCommit,
          projectId,
          issueIds,
          older,
          replacementId,
        ),
      ),
  });
}

/**
 * Edits, answers or withdraws a decision. A status change comes with the route its answer came by,
 * which the server code serving that route states: the REST handler, an MCP tool or the MCP App
 * view. Never pass a value decoded from a client's request body.
 */
export function changeDecision(member: Member, reference: string, ...change: DecisionChangeArgs) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        changeDecisionWith(decisionWritesPostgres(tx, member), member, reference, ...change),
      ),
    sqlite: (activity) => changeDecisionSqlite(activity, member, reference, ...change),
  });
}

export function changeDecisionAnswer(
  member: Member,
  reference: string,
  input: typeof AnswerChange.Type,
) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        changeAnswerWith(decisionWritesPostgres(tx, member), member, reference, input),
      ),
    sqlite: (activity) => changeAnswerSqlite(activity, member, reference, input),
  });
}

/** The route of an answer through the REST API: IRC when it cites an IRC message, else Decisions. */
const restAnswerRoute = (change: typeof StatusChange.Type): CallerAnswerRoute => ({
  channel: change.chatAnswerSource?.kind === "ircMessage" ? "irc" : "decisions",
});

const decodeRevision = (item: RevisionItem) =>
  Effect.map(Schema.decodeUnknownEffect(DecisionMember)(item.savedBy), (savedBy) => ({
    ...item,
    savedBy,
  }));

export function listRevisions(
  member: Member,
  id: string,
  query: { limit?: number; cursor?: string },
) {
  return Effect.gen(function* () {
    const result = yield* onBackend({
      postgres: (db) =>
        db.transaction((tx) => listRevisionsPostgres(tx, member, id, query), postgresReadSnapshot),
      sqlite: ({ db }) => listRevisionsSqlite(db, member, id, query),
    });
    return { ...result, items: yield* Effect.forEach(result.items, decodeRevision) };
  });
}

function getRevision(member: Member, id: string, revisionId: string) {
  return Effect.gen(function* () {
    const result = yield* onBackend({
      postgres: (db) =>
        db.transaction(
          (tx) => getRevisionPostgres(tx, member, id, revisionId),
          postgresReadSnapshot,
        ),
      sqlite: ({ db }) => getRevisionSqlite(db, member, id, revisionId),
    });
    return {
      ...result,
      revision: yield* decodeRevision(result.revision),
      snapshot: yield* Schema.decodeUnknownEffect(DecisionSnapshot)({
        answerNotes: null,
        answerProvenance: null,
        ...(result.snapshot as object),
        canAnswer: false,
        canChangeAnswer: false,
        canReassign: false,
        canWithdraw: false,
      }),
    };
  });
}

export const decisionGroup = HttpApiGroup.make("decisions")
  .add(
    HttpApiEndpoint.get("decisions", "/decisions", {
      query: Query,
      success: pageOf(Decision),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("decisionCounts", "/decisions/counts", {
      query: CountQuery,
      success: DecisionCounts,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("decision", "/decisions/:id", {
      params: { id: DecisionRef },
      success: Detail,
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("updateDecision", "/decisions/:id", {
      params: { id: DecisionRef },
      payload: DecisionEdit,
      success: Detail,
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("changeStatus", "/decisions/:id/status", {
      params: { id: DecisionRef },
      payload: StatusChange,
      success: Detail,
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("changeAnswer", "/decisions/:id/answer", {
      params: { id: DecisionRef },
      payload: AnswerChange,
      success: Detail,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("listRevisions", "/decisions/:id/revisions", {
      params: { id: DecisionRef },
      query: PageQuery,
      success: pageOf(RevisionMetadata),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("getRevision", "/decisions/:id/revisions/:revisionId", {
      params: { id: DecisionRef, revisionId: Uuid },
      success: RevisionDetail,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("logDecision", "/decisions", {
      payload: NewDecision,
      success: Detail.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const decisionHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof decisionGroup>,
) =>
  handlers
    .handle("decisions", ({ query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          Effect.flatMap(serviceDecisionQuery(member, query), (scoped) =>
            listDecisions(member, scoped),
          ),
        ),
      ),
    )
    .handle("decisionCounts", ({ query }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => countDecisions(member, query))),
    )
    .handle("decision", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          Effect.flatMap(getDecision(member, params.id), (decision) =>
            serviceDecisionVisible(member, decision),
          ),
        ),
      ),
    )
    .handle("updateDecision", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => changeDecision(member, params.id, payload)),
      ),
    )
    .handle("changeStatus", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeDecision(member, params.id, payload, restAnswerRoute(payload)),
        ),
      ),
    )
    .handle("changeAnswer", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => changeDecisionAnswer(member, params.id, payload)),
      ),
    )
    .handle("listRevisions", ({ params, query }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => listRevisions(member, params.id, query))),
    )
    .handle("getRevision", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          getRevision(member, params.id, params.revisionId),
        ),
      ),
    )
    .handle("logDecision", ({ payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          Effect.andThen(
            requireServiceProject(member, payload.projectId),
            createDecision(member, payload),
          ),
        ),
      ),
    );
