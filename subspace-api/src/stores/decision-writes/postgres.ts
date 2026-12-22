import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { Database } from "../../db";
import type { Member } from "../../identity";
import { lockIssues } from "../../issues";
import {
  comments,
  decisionAnswerChanges,
  decisionIssues,
  decisionRevisions,
  decisions,
  projects,
  users,
} from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import { callerRecheckPostgres } from "../people/postgres";
import { decisionApprovalReadsPostgres } from "../decision-access/postgres";
import { postgresInitiativeAuthorisation } from "../initiative-access/postgres";
import { issueActivityInput } from "../issue-activity/activity";
import { appendPostgresIssueActivity, touchIssuePostgres } from "../issue-activity/postgres";
import { lookupIssuePostgres } from "../issue-lookup/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import {
  decisionSnapshotPostgres,
  getDecisionPostgres,
  linkedIssues,
  rowData,
} from "../decision-reads/postgres";
import type { DecisionWriteStore } from "./contract";

type Db = (typeof Database)["Service"];

/**
 * The PostgreSQL decision writes, on the caller's transaction. Its statements are the ones the
 * decision writes always made, and the database triggers still record the outcome and the
 * audit, inbox and live rows of each issue activity.
 */
export function decisionWritesPostgres(db: Db, member: Member): DecisionWriteStore {
  const org = member.organisationId;
  const orgScope = eq(decisions.organisationId, org);
  const authorisation = postgresInitiativeAuthorisation(db);
  return {
    lockIssues: () => lockIssues(db, member).pipe(Effect.asVoid),
    authorisation,
    recheck: callerRecheckPostgres(db),
    approvals: decisionApprovalReadsPostgres(db, member),
    project: (reference) =>
      Effect.gen(function* () {
        const policy = yield* authorisation.scoped(member);
        return (yield* lookupProjectPostgres(db, org, reference, policy))?.project;
      }),
    decision: (reference, projectId) =>
      Effect.gen(function* () {
        const policy = yield* authorisation.scoped(member);
        const [row] = yield* rowData(db, member, reference, projectId, policy);
        return row ? { decision: row.decision, project: row.project } : undefined;
      }),
    detail: (reference) => getDecisionPostgres(db, member, reference),
    snapshot: (id) => decisionSnapshotPostgres(db, member, id),
    hasAssignmentRevision: (decisionId) =>
      db
        .select({ id: decisionRevisions.id })
        .from(decisionRevisions)
        .where(
          and(
            eq(decisionRevisions.organisationId, org),
            eq(decisionRevisions.decisionId, decisionId),
            sql`${decisionRevisions.changedFields} ? 'assigneeId'`,
          ),
        )
        .limit(1)
        .pipe(Effect.map((rows) => rows.length > 0)),
    linkedIssueIds: (decisionId) =>
      Effect.gen(function* () {
        const policy = yield* authorisation.scoped(member);
        const links = yield* linkedIssues(db, member, [decisionId], policy);
        return (links.get(decisionId.toLowerCase()) ?? []).map(({ id }) => id);
      }),
    issue: (reference) =>
      Effect.gen(function* () {
        const issue = yield* lookupIssuePostgres(db, org, reference);
        if (!issue) return undefined;
        const policy = yield* authorisation.scoped(member);
        return !policy || (yield* lookupProjectPostgres(db, org, issue.projectId, policy))
          ? issue
          : undefined;
      }),
    humanMaker: (userId) =>
      db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.organisationId, org), eq(users.id, userId), isNull(users.agentRank)))
        .pipe(Effect.map(([row]) => row)),
    subspaceComment: (commentId, authorId) =>
      db
        .select({ id: comments.id })
        .from(comments)
        .where(
          and(
            eq(comments.organisationId, org),
            eq(comments.id, commentId),
            eq(comments.authorId, authorId),
            isNull(comments.deletedAt),
          ),
        )
        .for("share")
        .pipe(Effect.map(([row]) => row)),
    existingApproval: (projectId, field, target) =>
      db
        .select({ id: decisions.id })
        .from(decisions)
        .where(
          and(
            orgScope,
            eq(decisions.projectId, projectId),
            inArray(decisions.status, ["proposed", "accepted", "rejected"]),
            sql`${decisions.choices}->(${field}::text)->>'documentId' = ${target.documentId.toLowerCase()}`,
            sql`${decisions.choices}->(${field}::text)->>'documentRevision' = ${String(target.documentRevision)}`,
          ),
        )
        .orderBy(desc(decisions.createdAt), desc(decisions.id))
        .limit(1)
        .pipe(Effect.map(([row]) => row)),
    pendingApprovals: (projectId, issueIds, older) => {
      const ids = issueIds.map((id) => id.toLowerCase());
      const forIssue = (field: "designApproval" | "documentApproval") =>
        inArray(sql<string>`${decisions.choices}->(${field}::text)->>'issueId'`, ids);
      return db
        .select()
        .from(decisions)
        .where(
          and(
            orgScope,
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
    },
    setNextDecisionNumber: (projectId, next) =>
      db
        .update(projects)
        .set({ nextDecisionNumber: next })
        .where(and(eq(projects.organisationId, org), eq(projects.id, projectId)))
        .pipe(Effect.asVoid),
    insertDecision: (values) =>
      db
        .insert(decisions)
        .values(values)
        .returning()
        .pipe(Effect.map(([row]) => row)),
    updateDecision: (id, values) =>
      db
        .update(decisions)
        .set({ ...values, updatedAt: sql`now()` })
        .where(and(orgScope, eq(decisions.id, id)))
        .pipe(Effect.asVoid),
    editLinks: (decisionId, add, remove) =>
      Effect.gen(function* () {
        if (remove.length)
          yield* db
            .delete(decisionIssues)
            .where(
              and(
                eq(decisionIssues.organisationId, org),
                eq(decisionIssues.decisionId, decisionId),
                inArray(decisionIssues.issueId, remove),
              ),
            );
        if (add.length)
          yield* db.insert(decisionIssues).values(
            add.map((issueId) => ({
              organisationId: org,
              decisionId,
              issueId,
            })),
          );
      }),
    insertAnswerChange: (values) =>
      db
        .insert(decisionAnswerChanges)
        .values({ ...values, organisationId: org })
        .pipe(Effect.asVoid),
    insertRevision: (values) =>
      db
        .insert(decisionRevisions)
        .values({ organisationId: org, ...values })
        .onConflictDoNothing({
          target: [
            decisionRevisions.organisationId,
            decisionRevisions.decisionId,
            decisionRevisions.number,
          ],
        })
        .pipe(Effect.asVoid),
    touchIssue: (issueId) => touchIssuePostgres(db, org, issueId),
    recordActivity: (issueId, kind, data) =>
      appendPostgresIssueActivity(db, issueActivityInput(member, issueId, kind, data)).pipe(
        Effect.asVoid,
      ),
    audit: (fields) => recordAuditPostgres(db, member, fields).pipe(Effect.asVoid),
  };
}
