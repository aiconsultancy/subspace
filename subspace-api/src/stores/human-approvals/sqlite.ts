import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import { sqliteReadSnapshot, type SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { approveDesign, requestDesignChanges } from "../../decision-choices";
import type { Member } from "../../identity";
import { issueActivityInput } from "../issue-activity/activity";
import {
  type IssueActivityPublisher,
  type SqliteIssueTransaction,
  withSqliteIssueActivity,
} from "../issue-activity/sqlite";
import type {
  ApprovalIssue,
  ApprovalProject,
  HumanApprovalReads,
  HumanApprovalStore,
} from "./contract";
import {
  clearHumanApprovalReadinessWith,
  readHumanApprovalStatusWith,
  reconcileHumanApprovalReadinessWith,
} from "./policy";

type AppendActivity = Parameters<Parameters<typeof withSqliteIssueActivity>[2]>[1];
type Writer = Pick<Member, "organisationId" | "source" | "relayedCrew"> & {
  readonly id: string | null;
};

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/**
 * The SQLite approval reads, inside the caller's transaction or read snapshot. SQLite serialises
 * writes, so the evidence rows need no row lock; the PostgreSQL store takes the `FOR SHARE` locks.
 */
export function humanApprovalReadsSqlite(
  tx: SqliteIssueTransaction,
  member: Pick<Member, "organisationId">,
): HumanApprovalReads {
  const org = canonical(member.organisationId);
  return {
    documents: (issueId, scope) =>
      tx
        .select({
          id: sqlite.issueDocuments.id,
          reference: sqlite.issueDocuments.reference,
          type: sqlite.issueDocuments.type,
          documentTypeId: sqlite.issueDocuments.documentTypeId,
          revision: sqlite.issueDocuments.currentRevision,
          title: sqlite.documentRevisions.title,
        })
        .from(sqlite.issueDocuments)
        .innerJoin(
          sqlite.documentRevisions,
          and(
            eq(sqlite.issueDocuments.organisationId, sqlite.documentRevisions.organisationId),
            eq(sqlite.issueDocuments.id, sqlite.documentRevisions.documentId),
            eq(sqlite.issueDocuments.currentRevision, sqlite.documentRevisions.number),
          ),
        )
        .where(
          and(
            eq(sqlite.issueDocuments.organisationId, org),
            eq(sqlite.issueDocuments.issueId, canonical(issueId)),
            isNull(sqlite.issueDocuments.archivedAt),
            or(
              and(
                isNull(sqlite.issueDocuments.documentTypeId),
                inArray(sqlite.issueDocuments.type, scope.builtIn),
              ),
              inArray(sqlite.issueDocuments.documentTypeId, scope.custom.map(canonical)),
              scope.frontend ? eq(sqlite.issueDocuments.type, "design") : sql`false`,
            ),
          ),
        )
        .orderBy(sqlite.issueDocuments.reference),
    decisions: (issue) =>
      tx
        .select({
          reference: sqlite.decisions.identifier,
          status: sqlite.decisions.status,
          choices: sqlite.decisions.choices,
          option: sqlite.decisions.selectedOptionId,
        })
        .from(sqlite.decisions)
        .where(
          and(
            eq(sqlite.decisions.organisationId, org),
            eq(sqlite.decisions.projectId, canonical(issue.projectId)),
            or(
              sql`json_extract(${sqlite.decisions.choices}, '$.documentApproval.issueId') = ${canonical(issue.id)}`,
              sql`json_extract(${sqlite.decisions.choices}, '$.designApproval.issueId') = ${canonical(issue.id)}`,
            ),
            inArray(sqlite.decisions.status, ["accepted", "rejected", "proposed"]),
          ),
        )
        .orderBy(
          desc(
            sql`coalesce(${sqlite.decisions.acceptedAt}, ${sqlite.decisions.rejectedAt}, ${sqlite.decisions.createdAt})`,
          ),
          desc(sqlite.decisions.id),
        ),
    issueLabelIds: (issueId) =>
      tx
        .select({ id: sqlite.issueLabels.labelId })
        .from(sqlite.issueLabels)
        .where(
          and(
            eq(sqlite.issueLabels.organisationId, org),
            eq(sqlite.issueLabels.issueId, canonical(issueId)),
          ),
        )
        .pipe(Effect.map((rows) => rows.map(({ id }) => id))),
    frontendLabel: (labelIds) =>
      tx
        .select({ id: sqlite.labels.id })
        .from(sqlite.labels)
        .where(
          and(
            eq(sqlite.labels.organisationId, org),
            inArray(sqlite.labels.id, labelIds.map(canonical)),
            sql`lower(${sqlite.labels.name}) = 'frontend'`,
          ),
        )
        .limit(1)
        .pipe(Effect.map(([label]) => label !== undefined)),
    designs: (issueId) =>
      tx
        .select({
          documentId: sqlite.issueDocuments.id,
          revision: sqlite.documentRevisions.number,
          content: sqlite.documentRevisions.content,
        })
        .from(sqlite.issueDocuments)
        .innerJoin(
          sqlite.documentRevisions,
          and(
            eq(sqlite.documentRevisions.organisationId, sqlite.issueDocuments.organisationId),
            eq(sqlite.documentRevisions.documentId, sqlite.issueDocuments.id),
            eq(sqlite.documentRevisions.number, sqlite.issueDocuments.currentRevision),
          ),
        )
        .where(
          and(
            eq(sqlite.issueDocuments.organisationId, org),
            eq(sqlite.issueDocuments.issueId, canonical(issueId)),
            eq(sqlite.issueDocuments.type, "design"),
            isNull(sqlite.issueDocuments.archivedAt),
          ),
        ),
    designOutcomes: (issue) =>
      tx
        .select({ choices: sqlite.decisions.choices, status: sqlite.decisions.status })
        .from(sqlite.decisionIssues)
        .innerJoin(
          sqlite.decisions,
          and(
            eq(sqlite.decisions.organisationId, sqlite.decisionIssues.organisationId),
            eq(sqlite.decisions.id, sqlite.decisionIssues.decisionId),
          ),
        )
        .innerJoin(
          sqlite.users,
          and(
            eq(sqlite.users.organisationId, sqlite.decisions.organisationId),
            eq(
              sqlite.users.id,
              sql`coalesce(${sqlite.decisions.acceptedByUserId}, ${sqlite.decisions.rejectedByUserId})`,
            ),
          ),
        )
        .where(
          and(
            eq(sqlite.decisionIssues.organisationId, org),
            eq(sqlite.decisionIssues.issueId, canonical(issue.id)),
            eq(sqlite.decisions.projectId, canonical(issue.projectId)),
            or(
              and(
                eq(sqlite.decisions.status, "accepted"),
                eq(sqlite.decisions.selectedOptionId, approveDesign),
              ),
              and(
                eq(sqlite.decisions.status, "rejected"),
                eq(sqlite.decisions.selectedOptionId, requestDesignChanges),
              ),
            ),
            isNull(sqlite.users.agentRank),
          ),
        )
        .orderBy(
          sql`coalesce(${sqlite.decisions.acceptedAt}, ${sqlite.decisions.rejectedAt}) desc nulls first`,
          desc(sqlite.decisions.id),
        ),
    readyImage: (issueId, imageIds) =>
      tx
        .select({ id: sqlite.uploads.id })
        .from(sqlite.uploads)
        .where(
          and(
            eq(sqlite.uploads.organisationId, org),
            eq(sqlite.uploads.issueId, canonical(issueId)),
            eq(sqlite.uploads.kind, "image"),
            eq(sqlite.uploads.state, "ready"),
            inArray(sqlite.uploads.id, imageIds),
          ),
        )
        .limit(1)
        .pipe(Effect.map(([image]) => image !== undefined)),
    readyIssues: (projectId) =>
      tx
        .select({ id: sqlite.issues.id, projectId: sqlite.issues.projectId })
        .from(sqlite.issues)
        .where(
          and(
            eq(sqlite.issues.organisationId, org),
            eq(sqlite.issues.projectId, canonical(projectId)),
            eq(sqlite.issues.readyForAgents, true),
            isNull(sqlite.issues.archivedAt),
          ),
        ),
  };
}

/** The SQLite approval store: the reads, plus readiness writes and their activity in the same transaction. */
export function humanApprovalStoreSqlite(
  tx: SqliteIssueTransaction,
  member: Writer,
  append: AppendActivity,
): HumanApprovalStore {
  return {
    ...humanApprovalReadsSqlite(tx, member),
    clearReadiness: (issueId) =>
      tx
        .update(sqlite.issues)
        .set({
          readyForAgents: false,
          version: sql`${sqlite.issues.version} + 1`,
          updatedAt: sqlite.epochMilliseconds,
        })
        .where(
          and(
            eq(sqlite.issues.organisationId, canonical(member.organisationId)),
            eq(sqlite.issues.id, canonical(issueId)),
            eq(sqlite.issues.readyForAgents, true),
          ),
        )
        .returning({ id: sqlite.issues.id })
        .pipe(Effect.map((rows) => rows.length > 0)),
    recordActivity: (issueId, kind, data) =>
      append(issueActivityInput(member, canonical(issueId), kind, data)).pipe(Effect.asVoid),
  };
}

/** The status read, run in the caller's deferred snapshot so it does not take the write lock. */
export function readHumanApprovalStatusSqlite(
  db: SqliteDatabase,
  member: Pick<Member, "organisationId">,
  issue: ApprovalIssue,
  project: ApprovalProject,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      readHumanApprovalStatusWith(humanApprovalReadsSqlite(tx, member), issue, project),
    ),
  );
}

export function clearHumanApprovalReadinessSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
  member: Writer,
  issueId: string,
) {
  return withSqliteIssueActivity(db, publish, (tx, append) =>
    clearHumanApprovalReadinessWith(humanApprovalStoreSqlite(tx, member, append), issueId),
  );
}

export function reconcileHumanApprovalReadinessSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
  member: Writer,
  project: ApprovalProject & { id: string },
) {
  return withSqliteIssueActivity(db, publish, (tx, append) =>
    reconcileHumanApprovalReadinessWith(humanApprovalStoreSqlite(tx, member, append), project),
  );
}
