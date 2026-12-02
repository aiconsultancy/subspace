import { and, desc, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Effect, Schema, SchemaGetter } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { approvalCandidates } from "./approval-approvers";
import { approvalType } from "./document-approval-policy";
import { recordAudit } from "./audit";
import { Database } from "./db";
import {
  approvalTarget,
  approveDesign,
  approveDocument,
  ChatAnswerSource,
  ChoiceResolutionFields,
  DecisionChoices,
  type DesignApproval,
  resolveChoice,
  requestDesignChanges,
  validateChoices,
} from "./decision-choices";
import { AgentRank, CurrentMember, isAdministrator, memberKind, type Member } from "./identity";
import { Version } from "./initiative-contract";
import {
  initiativeMode,
  loadInitiativePolicy,
  readableIssueIds,
  readableProjectIds,
  requireProjectContributor,
  requireProjectWrite,
  scopedInitiativePolicy,
  visibleProjectFilter,
  waitingForInitiative,
  type InitiativePolicy,
} from "./initiative-policy";
import { addActivity, lockIssues, readIssue } from "./issues";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { cursorTime, encodeCursor, page, readCursor } from "./paging";
import { endpointErrors, problem, problemTypes, typedProblem, validationProblem } from "./problems";
import { readProject } from "./projects";
import {
  comments,
  issueDocuments,
  decisionIssues,
  decisionRevisions,
  decisions,
  decisionStatuses,
  evidenceKinds,
  issues,
  projects,
  users,
} from "./schema";
import {
  DateOnly,
  isUuid,
  Slug,
  dateTime,
  dateTimeOrNull,
  Line,
  NullableString,
  PageQuery,
  Paragraph,
  Ref,
  Timestamp,
  Uuid,
  today,
  pageOf,
} from "./validation";

const decisionNotFound =
  "Decision was not found. Use an identifier or ID returned by list decisions.";
const decisionIdentifierPattern = /^[Dd]-[0-9]{5,10}-[A-Za-z][A-Za-z0-9]{1,9}$/u;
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
const decisionSummary = {
  id: decisions.id,
  identifier: decisions.identifier,
  title: decisions.title,
  status: decisions.status,
};
const DecisionSummary = Schema.Struct({
  id: Uuid,
  identifier: DecisionIdentifier,
  title: Line(200),
  status: Status,
});
const DecisionMember = Schema.Struct({
  userId: Uuid,
  displayName: Line(120),
  available: Schema.Boolean,
  kind: Maker,
});
const Decision = Schema.Struct({
  id: Uuid,
  identifier: DecisionIdentifier,
  title: Line(200),
  status: Status,
  requiredApprover: Schema.optional(Schema.NullOr(DecisionMember)),
  hasChoices: Schema.optional(Schema.Boolean),
  canAnswer: Schema.Boolean,
  answerNotes: NullableString,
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
const Detail = Schema.Struct({
  decision: Schema.String,
  context: Schema.String,
  why: Schema.String,
  implications: Schema.String,
  alternatives: Schema.String,
  choices: Schema.optional(Schema.NullOr(DecisionChoices)),
  selectedOptionId: Schema.optional(Schema.NullOr(Schema.String)),
  chatExpiresAt: Schema.optional(Schema.NullOr(Timestamp)),
  chatAnswerSource: Schema.optional(Schema.NullOr(ChatAnswerSource)),
  recorderIrcAccount: Schema.optional(NullableString),
  acceptedAt: Schema.NullOr(Timestamp),
  acceptedByUserId: Schema.NullOr(Uuid),
  rejectedAt: Schema.NullOr(Timestamp),
  rejectedByUserId: Schema.NullOr(Uuid),
  provenance: Provenance,
  ...Decision.fields,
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
  supersedesId: NewDecision.fields.supersedesId,
  version: Schema.optional(Version),
});
export const StatusChange = Schema.Struct({
  status: Schema.Literals(["accepted", "rejected"]),
  ...ChoiceResolutionFields,
  answerNotes: Schema.optionalKey(Paragraph(2000)).annotateKey({
    description: "Plain text of up to 2,000 UTF-16 code units before trimming.",
  }),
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
  snapshot: Detail,
  currentVersion: Version,
  currentRevisionNumber: Version,
  previousRevisionId: Schema.NullOr(Uuid),
  nextRevisionId: Schema.NullOr(Uuid),
});

type Db = (typeof Database)["Service"];
function decisionMissing(db: Db, member: Member, detail = decisionNotFound) {
  return Effect.gen(function* () {
    const mode = yield* initiativeMode(db, member);
    return yield* Effect.fail(
      mode === "scoped"
        ? problem(404, detail)
        : typedProblem(404, problemTypes.legacyDecisionMissing, detail),
    );
  });
}
type Select = typeof decisions.$inferSelect;
const orgScope = (member: Member) => eq(decisions.organisationId, member.organisationId);

const projectJoin = (member: Member) =>
  and(eq(projects.organisationId, member.organisationId), eq(projects.id, decisions.projectId));
const actorJoin = (member: Member) =>
  and(eq(users.organisationId, member.organisationId), eq(users.id, decisions.recordedById));

const maker = alias(users, "decision_maker");

function joinedDecisions(db: Db, member: Member) {
  return db
    .select({
      decision: decisions,
      project: projects,
      actor: users,
      maker,
      cursorTime: cursorTime(decisions.createdAt),
    })
    .from(decisions)
    .innerJoin(projects, projectJoin(member))
    .innerJoin(users, actorJoin(member))
    .leftJoin(
      maker,
      and(eq(maker.organisationId, member.organisationId), eq(maker.id, decisions.madeByUserId)),
    );
}

function rowData(
  db: Db,
  member: Member,
  policy: InitiativePolicy | null,
  reference: string,
  project?: string,
) {
  return joinedDecisions(db, member).where(
    and(
      orgScope(member),
      visibleProjectFilter(policy, projects.initiativeId),
      isUuid(reference)
        ? eq(decisions.id, reference)
        : eq(decisions.identifier, reference.toUpperCase()),
      project ? eq(decisions.projectId, project) : undefined,
    ),
  );
}

type Joined = Effect.Success<ReturnType<typeof rowData>>[number];

function linkedIssues(
  db: Db,
  member: Member,
  ids: readonly string[],
  policy: InitiativePolicy | null,
) {
  if (!ids.length) return Effect.succeed(new Map<string, (typeof DecisionIssue.Type)[]>());
  return Effect.gen(function* () {
    const org = member.organisationId;
    const rows = yield* db
      .select({
        decisionId: decisionIssues.decisionId,
        id: issues.id,
        identifier: issues.identifier,
        title: issues.title,
      })
      .from(decisionIssues)
      .innerJoin(issues, and(eq(issues.organisationId, org), eq(issues.id, decisionIssues.issueId)))
      .where(
        and(
          eq(decisionIssues.organisationId, org),
          inArray(decisionIssues.decisionId, [...ids]),
          policy ? inArray(issues.projectId, readableProjectIds(db, member, policy)) : undefined,
        ),
      )
      .orderBy(issues.identifier, issues.id);
    return Map.groupBy(rows, ({ decisionId }) => decisionId);
  });
}

function decisionMember(actor: Member) {
  return {
    userId: actor.id,
    displayName: actor.displayName,
    available: actor.active,
    kind: memberKind(actor),
  };
}

function relatedSummaries(db: Db, member: Member, rows: Joined[], policy: InitiativePolicy | null) {
  const ids = [
    ...new Set(
      rows
        .flatMap(({ decision }) => [decision.supersedesId, decision.supersededById])
        .filter((id) => id !== null),
    ),
  ];
  return ids.length
    ? Effect.map(
        db
          .select(decisionSummary)
          .from(decisions)
          .where(
            and(
              orgScope(member),
              inArray(decisions.id, ids),
              policy
                ? inArray(decisions.projectId, readableProjectIds(db, member, policy))
                : undefined,
            ),
          ),
        (found) => new Map(found.map((row) => [row.id, row])),
      )
    : Effect.succeed(new Map<string, typeof DecisionSummary.Type>());
}

export function decisionDto(
  row: Joined,
  links: readonly (typeof DecisionIssue.Type)[],
  related: Map<string, typeof DecisionSummary.Type>,
  canAnswer: boolean,
  exposeApproval = true,
  requiredApprover: typeof DecisionMember.Type | null = null,
) {
  const { decision: record, project, actor } = row;
  const provenance: typeof Provenance.Type = {
    madeByType: record.madeByType,
    madeByUserId: record.madeByUserId,
    madeByAgentName: record.madeByAgentName,
    madeByAgentModel: record.madeByAgentModel,
    madeByAgentRank: record.madeByAgentRank,
    evidenceKind: record.evidenceKind,
    evidenceReference: record.evidenceReference,
    evidenceExcerpt: record.evidenceExcerpt,
  };
  return {
    id: record.id,
    identifier: record.identifier,
    title: record.title,
    decidedOn: record.decidedOn,
    status: record.status,
    hasChoices: record.choices !== null,
    requiredApprover,
    canAnswer,
    projectId: project.id,
    projectKey: project.key,
    project: { id: project.id, name: project.name, archived: project.archivedAt !== null },
    supersedesId:
      record.supersedesId && related.has(record.supersedesId) ? record.supersedesId : null,
    supersededById:
      record.supersededById && related.has(record.supersededById) ? record.supersededById : null,
    supersedes: record.supersedesId ? (related.get(record.supersedesId) ?? null) : null,
    supersededBy: record.supersededById ? (related.get(record.supersededById) ?? null) : null,
    issues: { items: links.slice(0, 50), count: links.length },
    tags: record.tags,
    ...provenance,
    recordedByUserId: actor.id,
    version: record.version,
    revisionNumber: record.version,
    createdAt: dateTime(record.createdAt),
    updatedAt: dateTime(record.updatedAt),
    decision: record.decision,
    context: record.context,
    why: record.why,
    implications: record.implications,
    alternatives: record.alternatives,
    choices: exposeApproval ? record.choices : null,
    selectedOptionId: exposeApproval ? record.selectedOptionId : null,
    answerNotes: exposeApproval ? record.answerNotes : null,
    chatExpiresAt: dateTimeOrNull(record.chatExpiresAt),
    chatAnswerSource: record.chatAnswerSource,
    recorderIrcAccount: actor.agentIrcNick,
    acceptedAt: dateTimeOrNull(record.acceptedAt),
    rejectedAt: dateTimeOrNull(record.rejectedAt),
    acceptedByUserId: record.acceptedByUserId,
    rejectedByUserId: record.rejectedByUserId,
    provenance,
    recordedBy: decisionMember(actor),
    madeBy: row.maker ? decisionMember(row.maker) : null,
  };
}

function requiredApproverFor(db: Db, member: Member, row: Joined, exposed: boolean) {
  return Effect.gen(function* () {
    const target = approvalTarget(row.decision.choices)?.target;
    const named = row.project.humanApprovalApprovers;
    if (!exposed || !target || row.decision.status !== "proposed" || !Object.keys(named).length)
      return null;
    const [document] = yield* db
      .select({ type: issueDocuments.type, documentTypeId: issueDocuments.documentTypeId })
      .from(issueDocuments)
      .where(
        and(
          eq(issueDocuments.organisationId, member.organisationId),
          eq(issueDocuments.id, target.documentId),
          eq(issueDocuments.issueId, target.issueId),
        ),
      );
    if (!document) return null;
    const userId = named[approvalType(document)];
    if (!userId) return null;
    const [user] = yield* db
      .select()
      .from(users)
      .where(and(eq(users.organisationId, member.organisationId), eq(users.id, userId)));
    return user ? decisionMember(user) : null;
  });
}

export function getDecision(db: Db, member: Member, reference: string) {
  return Effect.gen(function* () {
    const policy = yield* scopedInitiativePolicy(db, member);
    const [row] = yield* rowData(db, member, policy, reference);
    if (!row) return yield* decisionMissing(db, member);
    const { id } = row.decision;
    const links = yield* linkedIssues(db, member, [id], policy);
    const actionPolicy = yield* decisionActionPolicy(db, member, policy);
    const exposeApproval = yield* canReadApprovalTarget(db, member, policy, row.decision.choices);
    return decisionDto(
      row,
      links.get(id) ?? [],
      yield* relatedSummaries(db, member, [row], policy),
      yield* canAnswerDecision(db, member, actionPolicy, row),
      exposeApproval,
      yield* requiredApproverFor(db, member, row, exposeApproval),
    );
  });
}

function decisionSearch(search: string) {
  const reference = search.toUpperCase();
  if (decisionIdentifierPattern.test(reference)) return eq(decisions.identifier, reference);
  if (/^D-[0-9]{0,10}$/u.test(reference)) {
    // Five or more digits name a short reference. The delimiter keeps it
    // distinct from a longer number and matches the same number in any project.
    const prefix = reference.length >= 7 ? `${reference}-` : reference;
    return sql`starts_with(${decisions.identifier}, ${prefix})`;
  }
  if (/^D-[0-9]{5,10}-(?:[A-Z])?$/u.test(reference))
    return sql`starts_with(${decisions.identifier}, ${reference})`;
  return or(
    ...[
      decisions.title,
      decisions.decision,
      decisions.context,
      decisions.why,
      decisions.implications,
      decisions.alternatives,
    ].map((column) => sql`strpos(lower(${column}), ${search}) > 0`),
  );
}

function decisionFilters(
  db: Db,
  member: Member,
  policy: InitiativePolicy | null,
  filters: typeof CountQuery.Type,
) {
  const { project, issue, q, tag, madeByType } = filters;
  if (issue !== undefined && !isUuid(issue) && !/^.+-[1-9][0-9]*$/u.test(issue))
    return Effect.fail(validationProblem("issue", "Use an issue ID or identifier such as BIO-42."));
  if (policy?.waiting) return Effect.fail(waitingForInitiative());
  const search = q?.trim().toLowerCase();
  return Effect.succeed(
    and(
      orgScope(member),
      visibleProjectFilter(policy, projects.initiativeId),
      project !== undefined
        ? isUuid(project)
          ? eq(decisions.projectId, project)
          : eq(projects.key, project.toUpperCase())
        : undefined,
      madeByType ? eq(decisions.madeByType, madeByType) : undefined,
      tag !== undefined ? sql`${decisions.tags} @> ${JSON.stringify([tag])}::jsonb` : undefined,
      issue
        ? exists(
            db
              .select({ id: decisionIssues.issueId })
              .from(decisionIssues)
              .innerJoin(
                issues,
                and(
                  eq(issues.organisationId, member.organisationId),
                  eq(issues.id, decisionIssues.issueId),
                ),
              )
              .where(
                and(
                  eq(decisionIssues.organisationId, member.organisationId),
                  eq(decisionIssues.decisionId, decisions.id),
                  policy
                    ? inArray(issues.projectId, readableProjectIds(db, member, policy))
                    : undefined,
                  isUuid(issue) ? eq(issues.id, issue) : eq(issues.identifier, issue.toUpperCase()),
                ),
              ),
          )
        : undefined,
      search ? decisionSearch(search) : undefined,
    ),
  );
}

export const listDecisions = (member: Member, query: typeof Query.Type) =>
  Effect.flatMap(Database, (db) =>
    db.transaction(
      (tx) =>
        Effect.gen(function* () {
          const { limit = 50, cursor, status, ...queryFilters } = query;
          const anchor = yield* readCursor(cursor);
          const policy = yield* scopedInitiativePolicy(tx, member);
          const filters = yield* decisionFilters(tx, member, policy, queryFilters);
          const rows = yield* joinedDecisions(tx, member)
            .where(
              and(
                filters,
                status?.length ? inArray(decisions.status, [...status]) : undefined,
                anchor
                  ? sql`(${decisions.createdAt}, ${decisions.id}) < (${anchor.time}::timestamptz, ${anchor.id}::uuid)`
                  : undefined,
              ),
            )
            .orderBy(desc(decisions.createdAt), desc(decisions.id))
            .limit(limit + 1);
          const items = rows.slice(0, limit);
          const links = yield* linkedIssues(
            tx,
            member,
            items.map(({ decision }) => decision.id),
            policy,
          );
          const related = yield* relatedSummaries(tx, member, items, policy);
          const actionPolicy = yield* decisionActionPolicy(tx, member, policy);
          const last = items.at(-1);
          return {
            items: yield* Effect.forEach(items, (row) =>
              Effect.gen(function* () {
                const canAnswer = yield* canAnswerDecision(tx, member, actionPolicy, row);
                const exposeApproval = yield* canReadApprovalTarget(
                  tx,
                  member,
                  policy,
                  row.decision.choices,
                );
                return decisionDto(
                  row,
                  links.get(row.decision.id) ?? [],
                  related,
                  canAnswer,
                  exposeApproval,
                  yield* requiredApproverFor(tx, member, row, exposeApproval),
                );
              }),
            ),
            nextCursor:
              last && rows.length > limit ? encodeCursor(last.cursorTime, last.decision.id) : null,
          };
        }),
      { isolationLevel: "repeatable read", accessMode: "read only" },
    ),
  );

export const countDecisions = (member: Member, query: typeof CountQuery.Type) =>
  Effect.flatMap(Database, (db) =>
    db.transaction(
      (tx) =>
        Effect.gen(function* () {
          const policy = yield* scopedInitiativePolicy(tx, member);
          const filters = yield* decisionFilters(tx, member, policy, query);
          const rows = yield* tx
            .select({ status: decisions.status, count: sql<number>`count(*)::int` })
            .from(decisions)
            .innerJoin(projects, projectJoin(member))
            .innerJoin(users, actorJoin(member))
            .where(filters)
            .groupBy(decisions.status);
          const counts = { proposed: 0, accepted: 0, rejected: 0, superseded: 0, total: 0 };
          for (const { status, count } of rows) {
            counts[status] = count;
            counts.total += count;
          }
          return counts;
        }),
      { isolationLevel: "repeatable read", accessMode: "read only" },
    ),
  );

function statusFields(status: Select["status"], userId: string) {
  return {
    acceptedAt: status === "accepted" ? new Date() : null,
    acceptedByUserId: status === "accepted" ? userId : null,
    rejectedAt: status === "rejected" ? new Date() : null,
    rejectedByUserId: status === "rejected" ? userId : null,
  };
}

function auditDecision(
  db: Db,
  member: Member,
  decision: typeof Detail.Type,
  action: string,
  changes: Record<string, unknown>,
) {
  return recordAudit(db, member, {
    action,
    entityType: "Decision",
    entityId: decision.id,
    projectId: decision.projectId,
    summary: "Changed a project decision.",
    changes,
  });
}

function saveRevision(
  db: Db,
  member: Member,
  decision: typeof Detail.Type,
  changedFields: string[],
  existing = false,
) {
  return Effect.gen(function* () {
    // Persist the complete snapshot. The caller's read permissions apply when it is returned.
    const [row] = yield* rowData(db, member, null, decision.id);
    if (!row) return yield* decisionMissing(db, member);
    const links = yield* linkedIssues(db, member, [decision.id], null);
    const related = yield* relatedSummaries(db, member, [row], null);
    const snapshot = decisionDto(row, links.get(decision.id) ?? [], related, false);
    return yield* db
      .insert(decisionRevisions)
      .values({
        id: decision.revisionNumber === 1 ? decision.id : undefined,
        organisationId: member.organisationId,
        decisionId: decision.id,
        number: decision.revisionNumber,
        snapshot,
        savedBy: existing ? decision.recordedBy : decisionMember(member),
        savedAt: new Date(decision.updatedAt),
        changedFields,
      })
      .onConflictDoNothing({
        target: [
          decisionRevisions.organisationId,
          decisionRevisions.decisionId,
          decisionRevisions.number,
        ],
      });
  });
}

function replaceIssueLinks(db: Db, member: Member, record: Select, issueIds: readonly string[]) {
  return Effect.gen(function* () {
    const ids = [...new Set(issueIds)];
    for (const issueId of ids) {
      const issue = yield* readIssue(db, member, issueId);
      if (issue.projectId !== record.projectId)
        return yield* Effect.fail(problem(400, "Decision issues must belong to its project."));
    }
    yield* db
      .delete(decisionIssues)
      .where(
        and(
          eq(decisionIssues.organisationId, member.organisationId),
          eq(decisionIssues.decisionId, record.id),
        ),
      );
    if (ids.length)
      yield* db.insert(decisionIssues).values(
        ids.map((issueId) => ({
          organisationId: member.organisationId,
          decisionId: record.id,
          issueId,
        })),
      );
    return ids;
  });
}

function predecessor(
  db: Db,
  member: Member,
  projectId: string,
  targetId?: string | null,
  self?: string,
) {
  return Effect.gen(function* () {
    if (!targetId) return null;
    if (self && targetId === self)
      return yield* Effect.fail(problem(400, "A decision cannot supersede itself."));
    const policy = yield* scopedInitiativePolicy(db, member);
    const [target] = yield* rowData(db, member, policy, targetId, projectId);
    if (!target)
      return yield* decisionMissing(
        db,
        member,
        "The decision to supersede was not found in this project.",
      );
    if (target.decision.status !== "accepted" || target.decision.supersededById)
      return yield* Effect.fail(problem(409, "Choose a current accepted decision to supersede."));
    return target.decision;
  });
}

function supersede(db: Db, member: Member, target: Select, replacementId: string | null) {
  return Effect.gen(function* () {
    yield* saveRevision(db, member, yield* getDecision(db, member, target.id), [], true);
    yield* db
      .update(decisions)
      .set({
        status: "superseded",
        supersededById: replacementId,
        updatedAt: sql`now()`,
        version: target.version + 1,
      })
      .where(and(orgScope(member), eq(decisions.id, target.id)));
    const updated = yield* getDecision(db, member, target.id);
    yield* saveRevision(
      db,
      member,
      updated,
      replacementId ? ["status", "supersededById"] : ["status"],
    );
    yield* auditDecision(db, member, updated, "decisionSuperseded", {
      supersededById: replacementId,
    });
  });
}

type EarlierApproval = {
  field: NonNullable<ReturnType<typeof approvalTarget>>["field"];
  documentId: string;
  documentRevision: number;
};

export function supersedePendingApprovals(
  db: Db,
  member: Member,
  projectId: string,
  issueIds: readonly string[],
  older?: EarlierApproval,
  replacementId: string | null = null,
) {
  return Effect.gen(function* () {
    const ids = issueIds.map((id) => id.toLowerCase());
    const forIssue = (field: EarlierApproval["field"]) =>
      inArray(sql<string>`${decisions.choices}->(${field}::text)->>'issueId'`, ids);
    const earlier = yield* db
      .select()
      .from(decisions)
      .where(
        and(
          orgScope(member),
          eq(decisions.projectId, projectId),
          eq(decisions.status, "proposed"),
          older
            ? and(
                forIssue(older.field),
                sql`${decisions.choices}->(${older.field}::text)->>'documentId' = ${older.documentId.toLowerCase()}`,
                sql`(${decisions.choices}->(${older.field}::text)->>'documentRevision')::int < ${older.documentRevision}`,
              )
            : or(forIssue("designApproval"), forIssue("documentApproval")),
        ),
      );
    for (const prior of earlier) yield* supersede(db, member, prior, replacementId);
  });
}

function notifyDecision(
  db: Db,
  member: Member,
  decisionId: string,
  issueIds: readonly string[],
  kind: string,
) {
  return Effect.forEach(
    new Set(issueIds),
    (issueId) =>
      Effect.gen(function* () {
        yield* db
          .update(issues)
          .set({ lastActivityAt: sql`greatest(${issues.lastActivityAt}, now())` })
          .where(and(eq(issues.organisationId, member.organisationId), eq(issues.id, issueId)));
        yield* addActivity(db, member, issueId, kind, { decisionId });
      }),
    { discard: true },
  );
}

function resolveMaker(db: Db, member: Member, input: typeof NewDecision.Type) {
  return Effect.gen(function* () {
    const madeByType = input.madeByType ?? memberKind(member);
    if (madeByType === "human") {
      if (input.madeByAgentName || input.madeByAgentRank || input.madeByAgentModel)
        return yield* Effect.fail(problem(400, "Remove agent provenance from a human decision."));
      const id = input.madeByUserId ?? (!input.madeByType && !member.agentRank ? member.id : null);
      const needsEvidence =
        input.madeByType !== undefined || id !== member.id || member.agentRank !== null;
      if (!id || (needsEvidence && (!input.evidenceKind || !input.evidenceReference?.trim())))
        return yield* Effect.fail(
          problem(400, "A human decision needs a human maker, an evidence kind and reference."),
        );
      const [maker] = yield* db
        .select({ id: users.id })
        .from(users)
        .where(
          and(
            eq(users.organisationId, member.organisationId),
            eq(users.id, id),
            isNull(users.agentRank),
          ),
        );
      if (!maker)
        return yield* Effect.fail(problem(400, "Choose an existing human user as the maker."));
      if (input.evidenceKind === "subspaceComment") {
        const reference = input.evidenceReference;
        const [comment] =
          reference && isUuid(reference)
            ? yield* db
                .select({ id: comments.id })
                .from(comments)
                .where(
                  and(
                    eq(comments.organisationId, member.organisationId),
                    eq(comments.id, reference),
                    eq(comments.authorId, id),
                    isNull(comments.deletedAt),
                  ),
                )
                .for("share")
            : [];
        if (!comment)
          return yield* Effect.fail(
            problem(
              400,
              "Use the ID of an undeleted comment written by the decision's human maker.",
            ),
          );
      }
      return { madeByType, madeByUserId: id };
    }

    if (!member.agentRank)
      return yield* Effect.fail(
        problem(
          403,
          "Decision provenance rule 3: humans cannot record agent decisions. Ask the agent to record its own decision.",
        ),
      );
    if (input.madeByUserId)
      return yield* Effect.fail(
        problem(400, "Do not supply madeByUserId for an agent decision; the server resolves it."),
      );
    const relayed = member.relayedCrew;
    const rank = input.madeByAgentRank ?? (relayed ? "crew" : member.agentRank);
    const relay = rank === "crew" && (input.madeByAgentRank === "crew" || relayed != null);
    if (relay && member.agentRank !== "captain" && member.agentRank !== "rearAdmiral")
      return yield* Effect.fail(
        problem(
          403,
          "Decision provenance rule 3 (crew): only a registered captain or rear admiral may record a crew decision. Ask a registered agent to relay it.",
        ),
      );
    const name = input.madeByAgentName ?? (relay ? relayed?.name : member.displayName);
    const model = input.madeByAgentModel ?? (relay ? relayed?.model : member.agentModel);
    if (
      !name ||
      !model ||
      (input.madeByType &&
        !relay &&
        (!input.madeByAgentName || !input.madeByAgentModel || !input.madeByAgentRank))
    )
      return yield* Effect.fail(problem(400, "Supply the agent maker's name, rank and model."));
    if (
      !relay &&
      (rank !== member.agentRank || name.toLowerCase() !== member.displayName.toLowerCase())
    )
      return yield* Effect.fail(
        problem(403, "Use your own registered agent name and rank when recording your decision."),
      );
    return {
      madeByType,
      madeByUserId: relay ? null : member.id,
      madeByAgentName: name,
      madeByAgentRank: rank,
      madeByAgentModel: model,
    };
  });
}

function chatExpiry(member: Member, minutes: number | undefined, hasChoices: boolean) {
  return Effect.gen(function* () {
    if (!minutes) return undefined;
    if (member.agentRank !== "captain")
      return yield* Effect.fail(problem(403, "Only a captain can open a chat answer window."));
    if (!hasChoices)
      return yield* Effect.fail(problem(400, "A chat question needs selectable options."));
    return new Date(Date.now() + minutes * 60_000);
  });
}

function currentApprovalReference(
  db: Db,
  member: Member,
  projectId: string,
  target: typeof DesignApproval.Type,
  design: boolean,
) {
  return Effect.gen(function* () {
    const [row] = yield* db
      .select({
        reference: issueDocuments.reference,
        type: issueDocuments.type,
        documentTypeId: issueDocuments.documentTypeId,
      })
      .from(issueDocuments)
      .innerJoin(
        issues,
        and(
          eq(issues.organisationId, issueDocuments.organisationId),
          eq(issues.id, issueDocuments.issueId),
        ),
      )
      .where(
        and(
          eq(issueDocuments.organisationId, member.organisationId),
          eq(issueDocuments.id, target.documentId),
          eq(issueDocuments.issueId, target.issueId),
          design ? eq(issueDocuments.type, "design") : sql`${issueDocuments.type} <> 'design'`,
          eq(issueDocuments.currentRevision, target.documentRevision),
          isNull(issueDocuments.archivedAt),
          eq(issues.projectId, projectId),
          isNull(issues.archivedAt),
        ),
      );
    if (!row)
      return yield* Effect.fail(
        problem(
          409,
          design
            ? "Choose the current design revision on an active issue in this project."
            : "Choose the current document revision on an active issue in this project.",
        ),
      );
    return row;
  });
}

function decisionActionPolicy(db: Db, member: Member, policy: InitiativePolicy | null) {
  return Effect.gen(function* () {
    if (policy || !isAdministrator(member)) return policy;
    const mode = yield* initiativeMode(db, member);
    return mode === "scoped" ? yield* loadInitiativePolicy(db, member, undefined, mode) : null;
  });
}

export function canReadApprovalTarget(
  db: Db,
  member: Member,
  policy: InitiativePolicy | null,
  choices: Select["choices"],
) {
  return Effect.gen(function* () {
    const approval = approvalTarget(choices);
    if (!policy || !approval) return true;
    const [target] = yield* db
      .select({ id: issueDocuments.id })
      .from(issueDocuments)
      .where(
        and(
          eq(issueDocuments.organisationId, member.organisationId),
          eq(issueDocuments.id, approval.target.documentId),
          eq(issueDocuments.issueId, approval.target.issueId),
          inArray(issueDocuments.originalProjectId, readableProjectIds(db, member, policy)),
          inArray(issueDocuments.issueId, readableIssueIds(db, member, policy)),
        ),
      );
    return Boolean(target);
  });
}

function requireDecisionAnswer(
  db: Db,
  member: Member,
  policy: InitiativePolicy | null,
  { decision, project }: Joined,
) {
  return Effect.gen(function* () {
    if (project.initiativeId || !isAdministrator(member))
      yield* requireProjectContributor(policy, project);
    if (decision.status !== "proposed" || project.archivedAt)
      return yield* Effect.fail(
        problem(
          409,
          "Only proposed decisions on active projects can be changed.",
          decision.version,
        ),
      );
    if (decision.choices && member.source === "mcp")
      return yield* Effect.fail(
        problem(403, "Answer this proposal from the chat controls or Decisions."),
      );
    if (member.agentRank && (decision.choices || (policy && decision.madeByType === "human")))
      return yield* Effect.fail(problem(403, "A person must resolve this decision."));
    const approval = approvalTarget(decision.choices);
    if (approval) {
      if (
        !isAdministrator(member) &&
        !(yield* canReadApprovalTarget(db, member, policy, decision.choices))
      )
        return yield* Effect.fail(problem(404, "Document not found."));
      const document = yield* currentApprovalReference(
        db,
        member,
        decision.projectId,
        approval.target,
        approval.field === "designApproval",
      );
      const requiredUser = project.humanApprovalApprovers[approvalType(document)];
      if (
        requiredUser &&
        (member.id !== requiredUser ||
          !(yield* approvalCandidates(db, member, project.initiativeId, requiredUser)).length)
      )
        return yield* Effect.fail(
          problem(403, "The project’s selected approver must resolve this decision."),
        );
    }
  });
}

function canAnswerDecision(db: Db, member: Member, policy: InitiativePolicy | null, row: Joined) {
  if (member.agentRank && row.decision.recordedById !== member.id) return Effect.succeed(false);
  return requireDecisionAnswer(db, member, policy, row).pipe(
    Effect.catchIf(
      (error) => "status" in error && error.status < 500,
      () => Effect.succeed(false),
    ),
    Effect.map((outcome) => outcome !== false),
  );
}

export const createDecision = (member: Member, input: typeof NewDecision.Type) =>
  Effect.flatMap(Database, (db) =>
    db.transaction((tx) =>
      Effect.gen(function* () {
        yield* lockIssues(tx, member);
        const { issueIds, chatAnswerWindowMinutes, ...fields } = input;
        const provenance = yield* resolveMaker(tx, member, input);
        const { project } = yield* readProject(tx, member, fields.projectId);
        yield* requireProjectWrite(tx, member, project);
        if (project.archivedAt)
          return yield* Effect.fail(
            problem(409, "Unarchive the project before logging decisions."),
          );
        const status = fields.status ?? "proposed";
        if (fields.choices) {
          yield* validateChoices(fields.choices);
          if (status !== "proposed")
            return yield* Effect.fail(problem(400, "Create decisions with options as proposals."));
        }
        let choices = fields.choices;
        let linkedIssueIds = issueIds ?? [];
        const approval = approvalTarget(choices);
        if (choices && approval) {
          if (!member.agentRank)
            return yield* Effect.fail(
              problem(403, "An agent must submit a document for human approval."),
            );
          if (
            approval.target.revisionNotes !== undefined ||
            chatAnswerWindowMinutes !== undefined
          ) {
            return yield* Effect.fail(
              problem(
                400,
                "Answer a document approval in Decisions and enter feedback when requesting changes.",
              ),
            );
          }
          const { reference: documentReference } = yield* currentApprovalReference(
            tx,
            member,
            project.id,
            approval.target,
            approval.field === "designApproval",
          );
          const [existing] = yield* tx
            .select({ id: decisions.id })
            .from(decisions)
            .where(
              and(
                eq(decisions.organisationId, member.organisationId),
                eq(decisions.projectId, project.id),
                inArray(decisions.status, ["proposed", "accepted", "rejected"]),
                sql`${decisions.choices}->(${approval.field}::text)->>'documentId' = ${approval.target.documentId.toLowerCase()}`,
                sql`${decisions.choices}->(${approval.field}::text)->>'documentRevision' = ${String(approval.target.documentRevision)}`,
              ),
            )
            .orderBy(desc(decisions.createdAt), desc(decisions.id))
            .limit(1);
          if (existing) return yield* getDecision(tx, member, existing.id);
          choices = {
            ...choices,
            [approval.field]: {
              ...approval.target,
              issueId: approval.target.issueId.toLowerCase(),
              documentId: approval.target.documentId.toLowerCase(),
              documentReference,
            },
          };
          linkedIssueIds = [...new Set([...linkedIssueIds, approval.target.issueId.toLowerCase()])];
        }
        const chatExpiresAt = yield* chatExpiry(member, chatAnswerWindowMinutes, !!choices);
        const target = yield* predecessor(tx, member, project.id, fields.supersedesId);
        const number = project.nextDecisionNumber;
        if (number === 2_147_483_647)
          return yield* Effect.fail(problem(409, "This project has reached its decision limit."));
        yield* tx
          .update(projects)
          .set({ nextDecisionNumber: number + 1 })
          .where(
            and(eq(projects.organisationId, member.organisationId), eq(projects.id, project.id)),
          );
        const [row] = yield* tx
          .insert(decisions)
          .values({
            ...fields,
            choices,
            ...provenance,
            ...statusFields(status, member.id),
            organisationId: member.organisationId,
            recordedById: member.id,
            identifier: `D-${String(number).padStart(5, "0")}-${project.key}`,
            chatExpiresAt,
            tags: [...new Set(fields.tags)],
            status,
          })
          .returning();
        if (!row) return yield* Effect.fail(problem(500, "The decision could not be saved."));
        const targets = yield* replaceIssueLinks(tx, member, row, linkedIssueIds);
        if (status === "accepted" && target) yield* supersede(tx, member, target, row.id);
        if (approval)
          yield* supersedePendingApprovals(
            tx,
            member,
            row.projectId,
            [approval.target.issueId],
            { ...approval.target, field: approval.field },
            row.id,
          );
        const result = yield* getDecision(tx, member, row.id);
        yield* saveRevision(tx, member, result, ["created"]);
        yield* auditDecision(tx, member, result, "decisionLogged", { status });
        yield* notifyDecision(tx, member, row.id, targets, "decision.logged");
        return result;
      }),
    ),
  );

export function queueDocumentApproval(
  db: Db,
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
  const design = document.type === "design";
  const field = design ? "designApproval" : "documentApproval";
  const approve = design ? approveDesign : approveDocument;
  return createDecision(member, {
    projectId,
    title: `Approve ${document.reference} revision ${document.currentRevision}`,
    decision: `Review ${document.reference} revision ${document.currentRevision} before implementation.`,
    decidedOn: today(),
    choices: {
      [field]: {
        issueId: document.issueId,
        documentId: document.id,
        documentRevision: document.currentRevision,
      },
      options: [
        { id: approve, label: design ? "Approve design" : "Approve document" },
        { id: requestDesignChanges, label: "Request changes" },
      ],
      recommendedOptionId: approve,
    },
  }).pipe(Effect.provideService(Database, db));
}

export function changeDecision(
  member: Member,
  reference: string,
  input: typeof DecisionEdit.Type | typeof StatusChange.Type,
  trustedChat?: "slack",
) {
  return Effect.flatMap(Database, (db) =>
    db.transaction((tx) =>
      Effect.gen(function* () {
        yield* lockIssues(tx, member);
        const policy = yield* scopedInitiativePolicy(tx, member);
        const [joined] = yield* rowData(tx, member, policy, reference);
        if (!joined) return yield* decisionMissing(tx, member);
        const actor = yield* requireProjectWrite(tx, member, joined.project);
        const prior = joined.decision;
        const { id } = prior;
        if (member.agentRank && prior.recordedById !== member.id)
          return yield* Effect.fail(problem(403, "Agents can change decisions they recorded."));
        if (input.version !== undefined && input.version !== prior.version)
          return yield* Effect.fail(problem(409, "The decision version is stale.", prior.version));
        if (prior.status !== "proposed" || joined.project.archivedAt)
          return yield* Effect.fail(
            problem(
              409,
              "Only proposed decisions on active projects can be changed.",
              prior.version,
            ),
          );
        if (
          "chatAnswerSource" in input &&
          input.chatAnswerSource?.kind === "slackMessage" &&
          trustedChat !== "slack"
        )
          return yield* Effect.fail(problem(403, "Submit Slack answers through the Slack relay."));
        const status = "status" in input ? input.status : undefined;
        if (status) {
          const actionPolicy = yield* decisionActionPolicy(
            tx,
            actor,
            yield* scopedInitiativePolicy(tx, actor),
          );
          yield* requireDecisionAnswer(tx, actor, actionPolicy, joined);
        }
        const approval = approvalTarget(prior.choices);
        const resolution =
          "status" in input
            ? yield* resolveChoice(prior, input, memberKind(member) === "agent", new Date())
            : {};
        const {
          version: _version,
          issueIds,
          chatAnswerWindowMinutes,
          ...fields
        } = "status" in input ? {} : input;
        if (approvalTarget(fields.choices) || (approval && fields.choices))
          return yield* Effect.fail(
            problem(400, "Create a new proposal to change a document approval target."),
          );
        if (approval && issueIds && !issueIds.includes(approval.target.issueId))
          return yield* Effect.fail(
            problem(400, "Keep the work issue linked to the document approval."),
          );
        if (approval && chatAnswerWindowMinutes !== undefined)
          return yield* Effect.fail(problem(400, "Answer this document approval in Decisions."));
        if (fields.choices) {
          if (input.version !== prior.version)
            return yield* Effect.fail(
              problem(409, "Read the current proposal before editing its options.", prior.version),
            );
          yield* validateChoices(fields.choices);
        }
        if (
          chatAnswerWindowMinutes &&
          (prior.recordedById !== member.id || input.version !== prior.version)
        )
          return yield* Effect.fail(
            problem(
              409,
              "Only the recording captain can open a current proposal in chat.",
              prior.version,
            ),
          );
        const chatExpiresAt = yield* chatExpiry(
          member,
          chatAnswerWindowMinutes,
          !!(fields.choices ?? prior.choices),
        );
        const attribution = resolution.selectedOptionId
          ? {
              madeByType: "human" as const,
              madeByUserId: member.id,
              madeByAgentName: null,
              madeByAgentRank: null,
              madeByAgentModel: null,
            }
          : {};
        const changedFields = Object.keys(input).filter(
          (key) => key !== "version" && (key !== "answerNotes" || resolution.answerNotes),
        );
        if (resolution.selectedOptionId) changedFields.push("madeBy");
        if (!changedFields.length)
          return yield* Effect.fail(problem(400, "Supply a decision field to change."));
        const targetId =
          fields.supersedesId === undefined ? prior.supersedesId : fields.supersedesId;
        const target =
          status === "accepted" || fields.supersedesId !== undefined
            ? yield* predecessor(tx, member, prior.projectId, targetId, id)
            : null;
        const before = yield* getDecision(tx, member, id);
        yield* saveRevision(tx, member, before, [], true);
        if (issueIds) yield* replaceIssueLinks(tx, member, prior, issueIds);
        yield* tx
          .update(decisions)
          .set({
            ...fields,
            ...(status ? { status, ...statusFields(status, member.id) } : {}),
            ...resolution,
            ...attribution,
            chatExpiresAt,
            tags: fields.tags ? [...new Set(fields.tags)] : undefined,
            version: prior.version + 1,
            updatedAt: sql`now()`,
          })
          .where(and(orgScope(member), eq(decisions.id, id)));
        if (status === "accepted" && target) yield* supersede(tx, member, target, id);
        const result = yield* getDecision(tx, member, id);
        yield* saveRevision(tx, member, result, changedFields);
        yield* auditDecision(
          tx,
          member,
          result,
          status ? "decisionStatusChanged" : "decisionUpdated",
          { fields: changedFields },
        );
        const links =
          issueIds ??
          (yield* linkedIssues(tx, member, [id], policy)).get(id)?.map((row) => row.id) ??
          [];
        yield* notifyDecision(
          tx,
          member,
          id,
          links,
          status ? "decision.status-changed" : "decision.updated",
        );
        return result;
      }),
    ),
  );
}

function revisions(db: Db, member: Member, reference: string) {
  return Effect.gen(function* () {
    const current = yield* getDecision(db, member, reference);
    const { id } = current;
    const rows = yield* db
      .select()
      .from(decisionRevisions)
      .where(
        and(
          eq(decisionRevisions.organisationId, member.organisationId),
          eq(decisionRevisions.decisionId, id),
        ),
      )
      .orderBy(decisionRevisions.number);
    return {
      current,
      rows: rows.length
        ? rows
        : [
            {
              id,
              number: current.revisionNumber,
              savedAt: new Date(current.updatedAt),
              savedBy: current.recordedBy,
              snapshot: current,
              changedFields: [],
            },
          ],
    };
  });
}

function revisionMetadata(
  row: Pick<
    typeof decisionRevisions.$inferSelect,
    "id" | "number" | "savedAt" | "savedBy" | "changedFields"
  >,
) {
  return Effect.gen(function* () {
    const savedBy = yield* Schema.decodeUnknownEffect(DecisionMember)(row.savedBy);
    return {
      id: row.id,
      number: row.number,
      savedAt: dateTime(row.savedAt),
      changedFields: row.changedFields,
      savedBy,
    };
  });
}

export function listRevisions(
  member: Member,
  id: string,
  query: { limit?: number; cursor?: string },
) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const { current, rows } = yield* revisions(db, member, id);
    const key = (row: (typeof rows)[number]) => String(2147483647 - row.number).padStart(10, "0");
    const result = yield* page(
      rows.reverse(),
      { org: member.organisationId, decisionId: current.id },
      key,
      query.limit,
      query.cursor,
    );
    return { ...result, items: yield* Effect.forEach(result.items, revisionMetadata) };
  });
}

// Snapshots saved before `madeBy` existed name a human maker only through `madeByUserId`,
// which was always the recording member, so their saved `recordedBy` is the maker.
export function withMadeBy(snapshot: unknown) {
  if (typeof snapshot !== "object" || snapshot === null || "madeBy" in snapshot) return snapshot;
  const legacy = snapshot as { madeByUserId?: unknown; recordedBy?: unknown };
  return {
    ...snapshot,
    madeBy: typeof legacy.madeByUserId === "string" ? legacy.recordedBy : null,
  };
}

function getRevision(member: Member, id: string, revisionId: string) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const { current, rows } = yield* revisions(db, member, id);
    const index = rows.findIndex((row) => row.id === revisionId);
    const row = rows[index];
    if (!row) return yield* decisionMissing(db, member, "Decision revision not found.");
    let snapshot = yield* Schema.decodeUnknownEffect(Detail)({
      answerNotes: null,
      ...(withMadeBy(row.snapshot) as object),
      canAnswer: false,
    });
    const policy = yield* scopedInitiativePolicy(db, member);
    if (policy) {
      const historicIds = snapshot.issues.items.map(({ id }) => id);
      const visibleIssues = historicIds.length
        ? yield* db
            .select({ id: issues.id })
            .from(issues)
            .where(
              and(
                eq(issues.organisationId, member.organisationId),
                inArray(issues.id, historicIds),
                inArray(issues.projectId, readableProjectIds(db, member, policy)),
              ),
            )
        : [];
      const currentIssues = new Set(visibleIssues.map(({ id }) => id));
      const items = snapshot.issues.items.filter(({ id }) => currentIssues.has(id));
      const canReadApproval = yield* canReadApprovalTarget(
        db,
        member,
        policy,
        snapshot.choices ?? null,
      );
      const supersedes =
        snapshot.supersedesId === current.supersedesId ? snapshot.supersedes : null;
      const supersededBy =
        snapshot.supersededById === current.supersededById ? snapshot.supersededBy : null;
      snapshot = {
        ...snapshot,
        choices: canReadApproval ? snapshot.choices : null,
        selectedOptionId: canReadApproval ? snapshot.selectedOptionId : null,
        answerNotes: canReadApproval ? snapshot.answerNotes : null,
        supersedes,
        supersededBy,
        supersedesId: supersedes?.id ?? null,
        supersededById: supersededBy?.id ?? null,
        issues: { items, count: items.length },
      };
    }
    return {
      revision: yield* revisionMetadata(row),
      snapshot,
      currentVersion: current.version,
      currentRevisionNumber: current.revisionNumber,
      previousRevisionId: rows[index - 1]?.id ?? null,
      nextRevisionId: rows[index + 1]?.id ?? null,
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
      handleDb(Effect.flatMap(CurrentMember, (member) => listDecisions(member, query))),
    )
    .handle("decisionCounts", ({ query }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => countDecisions(member, query))),
    )
    .handle("decision", ({ params }) =>
      handleDb(
        Effect.gen(function* () {
          const db = yield* Database;
          const member = yield* CurrentMember;
          return yield* getDecision(db, member, params.id);
        }),
      ),
    )
    .handle("updateDecision", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => changeDecision(member, params.id, payload)),
      ),
    )
    .handle("changeStatus", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => changeDecision(member, params.id, payload)),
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
      handleDb(Effect.flatMap(CurrentMember, (member) => createDecision(member, payload))),
    );
