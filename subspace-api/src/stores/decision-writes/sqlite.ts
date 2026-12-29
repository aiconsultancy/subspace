import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import { decisionTextChanges, decisionTextValues } from "../../db/sqlite-decision-text";
import * as sqlite from "../../db/sqlite-schema";
import type { AnswerChange } from "../../decision-answer-contract";
import type { StatusChange } from "../../decisions";
import type { Member } from "../../identity";
import { recordDecisionActivitySqlite } from "../decision-activity/sqlite";
import { hasAnswer } from "../decision-access/policy";
import { queueDecisionOutcomeSqlite } from "../decision-outcomes/queue-sqlite";
import { decisionApprovalReadsSqlite } from "../decision-access/sqlite";
import {
  decisionSnapshotSqlite,
  getDecisionSqlite,
  linkedIssuesSqlite,
  rowDataSqlite,
} from "../decision-reads/sqlite";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { issueActivityInput } from "../issue-activity/activity";
import {
  type SqliteIssueTransaction,
  touchIssueSqlite,
  type AppendSqliteIssueActivity,
  type IssueActivityPublisher,
  type SqliteIssueActivity,
} from "../issue-activity/sqlite";
import { lookupIssueSqlite } from "../issue-lookup/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import { changeAnswerWith } from "./change-answer";
import type {
  DecisionInsert,
  DecisionUpdate,
  DecisionWriteStore,
  EarlierApproval,
  RevisionInsert,
} from "./contract";
import { changeDecisionWith, type DecisionChangeArgs, relaySlackAnswerWith } from "./policy";
import { createDecisionWith, type NewDecisionInput, queueDocumentApprovalWith } from "./creation";
import { supersedePendingApprovalsWith } from "./supersession";
import { callerRecheckSqlite } from "../people/sqlite";

// SQLite stores canonical lower-case UUID text, which its CHECK constraints enforce. Inputs keep
// the case the client sent, as PostgreSQL's UUID type compares them.
const canonical = (id: string) => id.toLowerCase();
const canonicalOrNull = (id: string | null | undefined) => (id ? canonical(id) : id);

function insertValues(organisationId: string, values: DecisionInsert) {
  return {
    ...values,
    organisationId: canonical(organisationId),
    projectId: canonical(values.projectId),
    recordedById: canonical(values.recordedById),
    supersedesId: canonicalOrNull(values.supersedesId),
    supersededById: canonicalOrNull(values.supersededById),
    madeByUserId: canonicalOrNull(values.madeByUserId),
    acceptedByUserId: canonicalOrNull(values.acceptedByUserId),
    rejectedByUserId: canonicalOrNull(values.rejectedByUserId),
    primaryIssueId: canonicalOrNull(values.primaryIssueId),
    assigneeId: canonicalOrNull(values.assigneeId),
    withdrawnByUserId: canonicalOrNull(values.withdrawnByUserId),
    ...decisionTextValues({
      title: values.title,
      decision: values.decision,
      context: values.context,
      why: values.why,
      implications: values.implications,
      alternatives: values.alternatives,
    }),
  };
}

function updateValues(values: DecisionUpdate) {
  const { title, decision, context, why, implications, alternatives, ...fields } = values;
  return {
    ...fields,
    supersedesId: canonicalOrNull(fields.supersedesId),
    supersededById: canonicalOrNull(fields.supersededById),
    madeByUserId: canonicalOrNull(fields.madeByUserId),
    acceptedByUserId: canonicalOrNull(fields.acceptedByUserId),
    rejectedByUserId: canonicalOrNull(fields.rejectedByUserId),
    primaryIssueId: canonicalOrNull(fields.primaryIssueId),
    assigneeId: canonicalOrNull(fields.assigneeId),
    withdrawnByUserId: canonicalOrNull(fields.withdrawnByUserId),
    ...decisionTextChanges({ title, decision, context, why, implications, alternatives }),
    updatedAt: sqlite.epochMilliseconds,
  };
}

/**
 * The SQLite decision writes, on the caller's transaction. `BEGIN IMMEDIATE` already holds the
 * organisation's write lock. Activity goes through `append`, which publishes after the commit.
 */
export function decisionWritesSqlite(
  tx: SqliteIssueTransaction,
  member: Member,
  append: AppendSqliteIssueActivity,
  publishAfterCommit: IssueActivityPublisher,
): DecisionWriteStore {
  const org = canonical(member.organisationId);
  const orgScope = eq(sqlite.decisions.organisationId, org);
  const decisionIn = (id: string) => and(orgScope, eq(sqlite.decisions.id, canonical(id)));
  const projectIn = (projectId: string) =>
    and(eq(sqlite.projects.organisationId, org), eq(sqlite.projects.id, canonical(projectId)));
  const approvalField = (field: "designApproval" | "documentApproval", part: string) =>
    sql`json_extract(${sqlite.decisions.choices}, ${`$.${field}.${part}`})`;
  const authorisation = sqliteInitiativeAuthorisation(tx);
  return {
    lockIssues: () => Effect.void,
    authorisation,
    recheck: callerRecheckSqlite(tx),
    approvals: decisionApprovalReadsSqlite(tx, member),
    project: (reference) =>
      Effect.gen(function* () {
        const policy = yield* authorisation.scoped(member);
        return (yield* lookupProjectSqlite(tx, org, reference, policy))?.project;
      }),
    decision: (reference, projectId) =>
      Effect.gen(function* () {
        const policy = yield* authorisation.scoped(member);
        const [row] = yield* rowDataSqlite(
          tx,
          { ...member, organisationId: org },
          reference,
          projectId,
          policy,
        );
        return row
          ? {
              decision: row.decision,

              project: {
                archivedAt: row.project.archivedAt,
                id: row.project.id,
                initiativeId: row.project.initiativeId,
                leadId: row.project.leadId,
                humanApprovalApprovers: row.project.humanApprovalApprovers,
                humanApprovalRules: row.project.humanApprovalRules,
                requiredHumanApprovalTypes: row.project.requiredHumanApprovalTypes,
              },
            }
          : undefined;
      }),
    detail: (reference) => getDecisionSqlite(tx, member, reference),
    snapshot: (id) => decisionSnapshotSqlite(tx, member, id),
    hasAssignmentRevision: (decisionId) =>
      tx
        .select({ id: sqlite.decisionRevisions.id })
        .from(sqlite.decisionRevisions)
        .where(
          and(
            eq(sqlite.decisionRevisions.organisationId, org),
            eq(sqlite.decisionRevisions.decisionId, canonical(decisionId)),
            sql`exists (select 1 from json_each(${sqlite.decisionRevisions.changedFields}) as field where field.value = 'assigneeId')`,
          ),
        )
        .limit(1)
        .pipe(Effect.map((rows) => rows.length > 0)),
    linkedIssueIds: (decisionId) =>
      Effect.gen(function* () {
        const policy = yield* authorisation.scoped(member);
        const id = canonical(decisionId);
        const links = yield* linkedIssuesSqlite(
          tx,
          { ...member, organisationId: org },
          [id],
          policy,
        );
        return (links.get(id) ?? []).map(({ id }) => id);
      }),
    issue: (reference) =>
      Effect.gen(function* () {
        const issue = yield* lookupIssueSqlite(tx, org, reference);
        if (!issue) return undefined;
        const policy = yield* authorisation.scoped(member);
        return !policy || (yield* lookupProjectSqlite(tx, org, issue.projectId, policy))
          ? issue
          : undefined;
      }),
    humanMaker: (userId) =>
      tx
        .select({ id: sqlite.users.id })
        .from(sqlite.users)
        .where(
          and(
            eq(sqlite.users.organisationId, org),
            eq(sqlite.users.id, canonical(userId)),
            isNull(sqlite.users.agentRank),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    subspaceComment: (commentId, authorId) =>
      tx
        .select({ id: sqlite.comments.id })
        .from(sqlite.comments)
        .where(
          and(
            eq(sqlite.comments.organisationId, org),
            eq(sqlite.comments.id, canonical(commentId)),
            eq(sqlite.comments.authorId, canonical(authorId)),
            isNull(sqlite.comments.deletedAt),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    existingApproval: (projectId, field, target) =>
      tx
        .select({ id: sqlite.decisions.id })
        .from(sqlite.decisions)
        .where(
          and(
            orgScope,
            eq(sqlite.decisions.projectId, canonical(projectId)),
            inArray(sqlite.decisions.status, ["proposed", "accepted", "rejected"]),
            sql`${approvalField(field, "documentId")} = ${canonical(target.documentId)}`,
            sql`${approvalField(field, "documentRevision")} = ${target.documentRevision}`,
          ),
        )
        .orderBy(desc(sqlite.decisions.createdAt), desc(sqlite.decisions.id))
        .limit(1)
        .pipe(Effect.map(([row]) => row)),
    pendingApprovals: (projectId, issueIds, older) => {
      const ids = issueIds.map(canonical);
      const forIssue = (field: "designApproval" | "documentApproval") =>
        inArray(approvalField(field, "issueId"), ids);
      return tx
        .select()
        .from(sqlite.decisions)
        .where(
          and(
            orgScope,
            eq(sqlite.decisions.projectId, canonical(projectId)),
            eq(sqlite.decisions.status, "proposed"),
            older
              ? and(
                  forIssue(older.field),
                  sql`${approvalField(older.field, "documentId")} = ${canonical(older.documentId)}`,
                  sql`cast(${approvalField(older.field, "documentRevision")} as integer) < ${older.documentRevision}`,
                )
              : or(forIssue("designApproval"), forIssue("documentApproval")),
          ),
        );
    },
    setNextDecisionNumber: (projectId, next) =>
      tx
        .update(sqlite.projects)
        .set({ nextDecisionNumber: next })
        .where(projectIn(projectId))
        .pipe(Effect.asVoid),
    insertDecision: (values) =>
      tx
        .insert(sqlite.decisions)
        .values(insertValues(org, values))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    updateDecision: (id, values) =>
      Effect.gen(function* () {
        const { status } = values;
        const outcome = status === "proposed" || (status && hasAnswer(status)) ? status : undefined;
        const [before] = outcome
          ? yield* tx
              .select({ status: sqlite.decisions.status })
              .from(sqlite.decisions)
              .where(decisionIn(id))
          : [];
        yield* tx.update(sqlite.decisions).set(updateValues(values)).where(decisionIn(id));
        if (
          outcome &&
          before &&
          (hasAnswer(before.status) || (before.status === "proposed" && hasAnswer(outcome)))
        )
          yield* queueDecisionOutcomeSqlite(tx, org, canonical(id), outcome);
      }),
    editLinks: (decisionId, add, remove) =>
      Effect.gen(function* () {
        const decision = canonical(decisionId);
        if (remove.length)
          yield* tx
            .delete(sqlite.decisionIssues)
            .where(
              and(
                eq(sqlite.decisionIssues.organisationId, org),
                eq(sqlite.decisionIssues.decisionId, decision),
                inArray(sqlite.decisionIssues.issueId, remove),
              ),
            );
        if (add.length)
          yield* tx.insert(sqlite.decisionIssues).values(
            add.map((issueId) => ({
              organisationId: org,
              decisionId: decision,
              issueId: canonical(issueId),
            })),
          );
      }),
    insertAnswerChange: (values) =>
      tx
        .insert(sqlite.decisionAnswerChanges)
        .values({ ...values, organisationId: org })
        .pipe(Effect.asVoid),
    insertRevision: (values: RevisionInsert) =>
      tx
        .insert(sqlite.decisionRevisions)
        .values({
          ...values,
          organisationId: org,
          decisionId: canonical(values.decisionId),
        })
        .onConflictDoNothing({
          target: [
            sqlite.decisionRevisions.organisationId,
            sqlite.decisionRevisions.decisionId,
            sqlite.decisionRevisions.number,
          ],
        })
        .pipe(Effect.asVoid),
    touchIssue: (issueId) => touchIssueSqlite(tx, org, issueId),
    recordActivity: (issueId, kind, data) =>
      append(issueActivityInput(member, canonical(issueId), kind, data)).pipe(Effect.asVoid),
    audit: (fields) => recordDecisionActivitySqlite(tx, member, fields, publishAfterCommit),
  };
}

export function createDecisionSqlite(
  activity: SqliteIssueActivity,
  member: Member,
  input: NewDecisionInput,
) {
  return activity.withIssueActivity((tx, append) =>
    createDecisionWith(
      decisionWritesSqlite(tx, member, append, activity.publishAfterCommit),
      member,
      input,
    ),
  );
}

export function changeDecisionSqlite(
  activity: SqliteIssueActivity,
  member: Member,
  reference: string,
  ...change: DecisionChangeArgs
) {
  return activity.withIssueActivity((tx, append) =>
    changeDecisionWith(
      decisionWritesSqlite(tx, member, append, activity.publishAfterCommit),
      member,
      reference,
      ...change,
    ),
  );
}

export function changeAnswerSqlite(
  activity: SqliteIssueActivity,
  member: Member,
  reference: string,
  input: typeof AnswerChange.Type,
) {
  return activity.withIssueActivity((tx, append) =>
    changeAnswerWith(
      decisionWritesSqlite(tx, member, append, activity.publishAfterCommit),
      member,
      reference,
      input,
    ),
  );
}

/** Answers through the Slack relay in one activity transaction; see `relaySlackAnswerWith`. */
export function relaySlackAnswerSqlite(
  activity: SqliteIssueActivity,
  member: Member,
  reference: string,
  answer: typeof StatusChange.Type,
) {
  return activity.withIssueActivity((tx, append) =>
    relaySlackAnswerWith(
      decisionWritesSqlite(tx, member, append, activity.publishAfterCommit),
      member,
      reference,
      answer,
    ),
  );
}

/** Queues a document approval on the caller's activity transaction, without opening another. */
export function queueDocumentApprovalSqlite(
  tx: SqliteIssueTransaction,
  member: Member,
  append: AppendSqliteIssueActivity,
  publishAfterCommit: IssueActivityPublisher,
  projectId: string,
  document: {
    id: string;
    issueId: string;
    reference: string;
    type: string;
    currentRevision: number;
  },
) {
  return queueDocumentApprovalWith(
    decisionWritesSqlite(tx, member, append, publishAfterCommit),
    member,
    projectId,
    document,
  );
}

/** Supersedes pending approvals on the caller's activity transaction, without opening another. */
export function supersedePendingApprovalsSqlite(
  tx: SqliteIssueTransaction,
  member: Member,
  append: AppendSqliteIssueActivity,
  publishAfterCommit: IssueActivityPublisher,
  projectId: string,
  issueIds: readonly string[],
  older?: EarlierApproval,
  replacementId: string | null = null,
) {
  return supersedePendingApprovalsWith(
    decisionWritesSqlite(tx, member, append, publishAfterCommit),
    member,
    projectId,
    issueIds,
    older,
    replacementId,
  );
}
