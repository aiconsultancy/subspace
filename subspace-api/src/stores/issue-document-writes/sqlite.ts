import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import * as sqlite from "../../db/sqlite-schema";
import { documentInsertsSqlite } from "../documents/sqlite";
import type { Member } from "../../identity";
import { readProjectForWriteSqlite } from "../../projects";
import type { EarlierApproval } from "../decision-writes/contract";
import {
  queueDocumentApprovalSqlite,
  supersedePendingApprovalsSqlite,
} from "../decision-writes/sqlite";
import { documentReadStoreSqlite } from "../document-reads/sqlite";
import { lookupDocumentTypeSqlite } from "../document-types/sqlite";
import {
  lookupReadableIssueSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import { humanApprovalStoreSqlite } from "../human-approvals/sqlite";
import { issueActivityInput } from "../issue-activity/activity";
import {
  type SqliteIssueTransaction,
  touchIssueSqlite,
  type AppendSqliteIssueActivity,
  type IssueActivityPublisher,
  type SqliteIssueActivity,
} from "../issue-activity/sqlite";
import { localMediaSqlite } from "../issue-media/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import { type DocumentEditInput, type DocumentWriteStore, type NewDocumentInput } from "./contract";
import { changeDocumentWith, createDocumentWith } from "./policy";

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/**
 * The SQLite document write statements for one caller, inside the caller's BEGIN IMMEDIATE
 * transaction. That transaction holds the write lock, so no row lock is taken here, and each write
 * re-reads the caller inside it. Activity and approval proposals go through `append`, which records
 * the audit, inbox and live rows in that same transaction.
 */
export function documentWritesSqlite(
  tx: SqliteIssueTransaction,
  member: Member,
  append: AppendSqliteIssueActivity,
  publishAfterCommit: IssueActivityPublisher,
): DocumentWriteStore {
  const org = canonical(member.organisationId);
  return {
    documents: documentReadStoreSqlite(tx, member),
    issue: (reference) =>
      Effect.flatMap(sqliteInitiativeAuthorisation(tx).scoped(member), (policy) =>
        lookupReadableIssueSqlite(tx, { organisationId: org }, policy, reference),
      ),
    writableProject: (projectId) =>
      readProjectForWriteSqlite(tx, member, projectId).pipe(Effect.map(({ project }) => project)),
    project: (reference) =>
      lookupProjectSqlite(tx, org, reference).pipe(Effect.map((row) => row?.project)),
    documentType: lookupDocumentTypeSqlite(tx),
    media: (issueId, body) => localMediaSqlite(tx, member, issueId, body, true),
    nextDocumentNumber: (projectId) =>
      tx
        .insert(sqlite.documentCounters)
        .values({ organisationId: org, projectId: canonical(projectId), number: 1 })
        .onConflictDoUpdate({
          target: [sqlite.documentCounters.organisationId, sqlite.documentCounters.projectId],
          set: { number: sql`${sqlite.documentCounters.number} + 1` },
          setWhere: sql`${sqlite.documentCounters.number} < 2147483647`,
        })
        .returning()
        .pipe(Effect.map(([counter]) => counter?.number)),
    ...documentInsertsSqlite(tx, member),
    insertMetadata: (values, createdAt) =>
      tx
        .insert(sqlite.issueDocuments)
        .values({ ...values, updatedAt: createdAt })
        .returning()
        .pipe(Effect.map(([row]) => row!)),
    updateDocument: (documentId, { currentRevision, archivedAt }) =>
      Effect.gen(function* () {
        yield* tx
          .update(sqlite.documents)
          .set({ revisionNumber: currentRevision, version: currentRevision, archivedAt })
          .where(
            and(
              eq(sqlite.documents.organisationId, org),
              eq(sqlite.documents.id, canonical(documentId)),
            ),
          );
        const [row] = yield* tx
          .update(sqlite.issueDocuments)
          .set({ updatedAt: sqlite.epochMilliseconds })
          .where(
            and(
              eq(sqlite.issueDocuments.organisationId, org),
              eq(sqlite.issueDocuments.id, canonical(documentId)),
            ),
          )
          .returning({ updatedAt: sqlite.issueDocuments.updatedAt });
        return row!.updatedAt;
      }),
    touchIssue: (issueId) => touchIssueSqlite(tx, org, issueId),
    recordActivity: (issueId, kind, data) =>
      append(issueActivityInput(member, canonical(issueId), kind, data)).pipe(Effect.asVoid),
    approvals: humanApprovalStoreSqlite(tx, member, append),
    queueApproval: (projectId, document) =>
      queueDocumentApprovalSqlite(tx, member, append, publishAfterCommit, projectId, document),
    supersedeApprovals: (projectId, issueIds, older: EarlierApproval) =>
      supersedePendingApprovalsSqlite(
        tx,
        member,
        append,
        publishAfterCommit,
        projectId,
        issueIds,
        older,
      ),
  };
}

/** Creates a document in one BEGIN IMMEDIATE transaction. Published events go out only after the commit. */
export function createDocumentSqlite(
  activity: SqliteIssueActivity,
  member: Member,
  reference: string,
  input: NewDocumentInput,
) {
  return activity.withIssueActivity((tx, append) =>
    createDocumentWith(
      documentWritesSqlite(tx, member, append, activity.publishAfterCommit),
      member,
      reference,
      input,
    ),
  );
}

/** Archives, restores or revises a document in one BEGIN IMMEDIATE transaction. */
export function changeDocumentSqlite(
  activity: SqliteIssueActivity,
  member: Member,
  reference: string,
  change: DocumentEditInput | boolean,
) {
  return activity.withIssueActivity((tx, append) =>
    changeDocumentWith(
      documentWritesSqlite(tx, member, append, activity.publishAfterCommit),
      member,
      reference,
      change,
    ),
  );
}
