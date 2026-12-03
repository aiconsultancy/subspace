import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { decisionTextChanges, decisionTextValues } from "../../db/sqlite-decision-text";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { isUuid } from "../../validation";
import { recordAuditSqlite } from "../audit/sqlite";
import { decisionApprovalReadsSqlite } from "../decision-access/sqlite";
import { decisionSnapshotSqlite, getDecisionSqlite } from "../decision-reads/sqlite";
import {
  readableProjectIdsSqlite,
  sqliteInitiativeAuthorisation,
  visibleProjectFilterSqlite,
} from "../initiative-access/sqlite";
import { issueActivityInput } from "../issue-activity/activity";
import {
  type IssueActivityPublisher,
  type SqliteIssueTransaction,
  withSqliteIssueActivity,
} from "../issue-activity/sqlite";
import { lookupIssueSqlite } from "../issue-lookup/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import type {
  DecisionInsert,
  DecisionUpdate,
  DecisionWriteStore,
  EarlierApproval,
  RevisionInsert,
} from "./contract";
import {
  type DecisionChange,
  changeDecisionWith,
  createDecisionWith,
  type NewDecisionInput,
  queueDocumentApprovalWith,
  supersedePendingApprovalsWith,
} from "./policy";

type AppendActivity = Parameters<Parameters<typeof withSqliteIssueActivity>[2]>[1];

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
  append: AppendActivity,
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
    approvals: decisionApprovalReadsSqlite(tx, member),
    project: (reference) =>
      Effect.gen(function* () {
        const policy = yield* authorisation.scoped(member);
        return (yield* lookupProjectSqlite(tx, org, reference, policy))?.project;
      }),
    decision: (reference, projectId) =>
      Effect.gen(function* () {
        const policy = yield* authorisation.scoped(member);
        const [row] = yield* tx
          .select({
            decision: sqlite.decisions,
            project: {
              archivedAt: sqlite.projects.archivedAt,
              initiativeId: sqlite.projects.initiativeId,
              humanApprovalApprovers: sqlite.projects.humanApprovalApprovers,
            },
          })
          .from(sqlite.decisions)
          .innerJoin(
            sqlite.projects,
            and(
              eq(sqlite.projects.organisationId, org),
              eq(sqlite.projects.id, sqlite.decisions.projectId),
            ),
          )
          .innerJoin(
            sqlite.users,
            and(
              eq(sqlite.users.organisationId, org),
              eq(sqlite.users.id, sqlite.decisions.recordedById),
            ),
          )
          .where(
            and(
              orgScope,
              visibleProjectFilterSqlite(policy, sqlite.projects.initiativeId),
              isUuid(reference)
                ? eq(sqlite.decisions.id, canonical(reference))
                : eq(sqlite.decisions.identifier, reference.toUpperCase()),
              projectId ? eq(sqlite.decisions.projectId, canonical(projectId)) : undefined,
            ),
          );
        return row;
      }),
    detail: (reference) => getDecisionSqlite(tx, member, reference),
    snapshot: (id) => decisionSnapshotSqlite(tx, member, id),
    linkedIssueIds: (decisionId) =>
      Effect.gen(function* () {
        const policy = yield* authorisation.scoped(member);
        const rows = yield* tx
          .select({ id: sqlite.issues.id })
          .from(sqlite.decisionIssues)
          .innerJoin(
            sqlite.issues,
            and(
              eq(sqlite.issues.organisationId, org),
              eq(sqlite.issues.id, sqlite.decisionIssues.issueId),
            ),
          )
          .where(
            and(
              eq(sqlite.decisionIssues.organisationId, org),
              eq(sqlite.decisionIssues.decisionId, canonical(decisionId)),
              policy
                ? inArray(sqlite.issues.projectId, readableProjectIdsSqlite(tx, member, policy))
                : undefined,
            ),
          )
          .orderBy(sql`${sqlite.issues.identifier} collate binary`, asc(sqlite.issues.id));
        return rows.map(({ id }) => id);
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
        const outcome =
          values.status === "accepted" || values.status === "rejected" ? values.status : undefined;
        const [before] = outcome
          ? yield* tx
              .select({
                status: sqlite.decisions.status,
                recordedById: sqlite.decisions.recordedById,
              })
              .from(sqlite.decisions)
              .where(decisionIn(id))
          : [];
        yield* tx.update(sqlite.decisions).set(updateValues(values)).where(decisionIn(id));
        if (outcome === undefined || before?.status !== "proposed") return;
        const [recorder] = yield* tx
          .select({
            id: sqlite.users.id,
            active: sqlite.users.active,
            rank: sqlite.users.agentRank,
            fleetId: sqlite.users.agentFleetId,
          })
          .from(sqlite.users)
          .where(
            and(eq(sqlite.users.organisationId, org), eq(sqlite.users.id, before.recordedById)),
          );
        if (
          !recorder?.active ||
          !recorder.fleetId ||
          (recorder.rank !== "captain" && recorder.rank !== "rearAdmiral")
        )
          return;
        yield* tx.insert(sqlite.decisionOutcomes).values({
          organisationId: org,
          decisionId: canonical(id),
          fleetId: recorder.fleetId,
          recordedById: recorder.id,
          recordedByRank: recorder.rank,
          status: outcome,
        });
      }),
    replaceLinks: (decisionId, issueIds) =>
      Effect.gen(function* () {
        const decision = canonical(decisionId);
        yield* tx
          .delete(sqlite.decisionIssues)
          .where(
            and(
              eq(sqlite.decisionIssues.organisationId, org),
              eq(sqlite.decisionIssues.decisionId, decision),
            ),
          );
        if (issueIds.length)
          yield* tx.insert(sqlite.decisionIssues).values(
            issueIds.map((issueId) => ({
              organisationId: org,
              decisionId: decision,
              issueId: canonical(issueId),
            })),
          );
      }),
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
    touchIssue: (issueId) =>
      tx
        .update(sqlite.issues)
        .set({
          lastActivityAt: sql`max(${sqlite.issues.lastActivityAt}, ${sqlite.epochMilliseconds})`,
        })
        .where(and(eq(sqlite.issues.organisationId, org), eq(sqlite.issues.id, canonical(issueId))))
        .pipe(Effect.asVoid),
    recordActivity: (issueId, kind, data) =>
      append(issueActivityInput(member, canonical(issueId), kind, data)).pipe(Effect.asVoid),
    audit: (fields) => recordAuditSqlite(tx, member, fields).pipe(Effect.asVoid),
  };
}

export function createDecisionSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
  member: Member,
  input: NewDecisionInput,
) {
  return withSqliteIssueActivity(db, publish, (tx, append) =>
    createDecisionWith(decisionWritesSqlite(tx, member, append), member, input),
  );
}

export function changeDecisionSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
  member: Member,
  reference: string,
  input: DecisionChange,
  trustedChat?: "slack",
) {
  return withSqliteIssueActivity(db, publish, (tx, append) =>
    changeDecisionWith(
      decisionWritesSqlite(tx, member, append),
      member,
      reference,
      input,
      trustedChat,
    ),
  );
}

/** Queues a document approval on the caller's `withSqliteIssueActivity` transaction, without opening another. */
export function queueDocumentApprovalSqlite(
  tx: SqliteIssueTransaction,
  member: Member,
  append: AppendActivity,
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
    decisionWritesSqlite(tx, member, append),
    member,
    projectId,
    document,
  );
}

/** Supersedes pending approvals on the caller's `withSqliteIssueActivity` transaction, without opening another. */
export function supersedePendingApprovalsSqlite(
  tx: SqliteIssueTransaction,
  member: Member,
  append: AppendActivity,
  projectId: string,
  issueIds: readonly string[],
  older?: EarlierApproval,
  replacementId: string | null = null,
) {
  return supersedePendingApprovalsWith(
    decisionWritesSqlite(tx, member, append),
    member,
    projectId,
    issueIds,
    older,
    replacementId,
  );
}
