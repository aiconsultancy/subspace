import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { readProjectForWriteSqlite } from "../../projects";
import type { EarlierApproval } from "../decision-writes/contract";
import {
  queueDocumentApprovalSqlite,
  supersedePendingApprovalsSqlite,
} from "../decision-writes/sqlite";
import { documentReadStoreSqlite } from "../document-reads/sqlite";
import { visibleIssueSqlite } from "../document-reads/visible-issue";
import { lookupDocumentTypeSqlite } from "../document-types/sqlite";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { humanApprovalStoreSqlite } from "../human-approvals/sqlite";
import { issueActivityInput } from "../issue-activity/activity";
import {
  type IssueActivityPublisher,
  type SqliteIssueTransaction,
  withSqliteIssueActivity,
} from "../issue-activity/sqlite";
import { localMediaSqlite } from "../issue-media/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import {
  type DocumentChange,
  type DocumentEditInput,
  type DocumentWriteStore,
  type NewDocumentInput,
} from "./contract";
import { changeDocumentWith, createDocumentWith } from "./policy";

type AppendActivity = Parameters<Parameters<typeof withSqliteIssueActivity>[2]>[1];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();
const canonicalOrNull = (id: string | null | undefined) => (id ? canonical(id) : id);

/**
 * The SQLite document write statements for one caller, inside the caller's BEGIN IMMEDIATE
 * transaction. That transaction holds the write lock, so no row lock is taken here, and each write
 * re-reads the caller inside it. Activity and approval proposals go through `append`, which records
 * the audit, inbox and live rows in that same transaction.
 */
export function documentWritesSqlite(
  tx: SqliteIssueTransaction,
  member: Member,
  append: AppendActivity,
): DocumentWriteStore {
  const org = canonical(member.organisationId);
  const orgScope = eq(sqlite.issueDocuments.organisationId, org);
  return {
    documents: documentReadStoreSqlite(tx, member),
    issue: (reference) =>
      Effect.flatMap(sqliteInitiativeAuthorisation(tx).scoped(member), (policy) =>
        visibleIssueSqlite(tx, member, policy, reference),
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
    insertDocument: (values) =>
      tx
        .insert(sqlite.issueDocuments)
        .values({
          ...values,
          organisationId: org,
          issueId: canonical(values.issueId),
          originalProjectId: canonical(values.originalProjectId),
          documentTypeId: canonicalOrNull(values.documentTypeId),
          authorId: canonical(values.authorId),
        })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    insertRevision: (values) =>
      tx
        .insert(sqlite.documentRevisions)
        .values({
          ...values,
          organisationId: org,
          documentId: canonical(values.documentId),
          authorId: canonical(values.authorId),
        })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    updateDocument: (documentId, change: DocumentChange) =>
      tx
        .update(sqlite.issueDocuments)
        .set({ ...change, updatedAt: sqlite.epochMilliseconds })
        .where(and(orgScope, eq(sqlite.issueDocuments.id, canonical(documentId))))
        .returning()
        .pipe(Effect.map(([row]) => row)),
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
    approvals: humanApprovalStoreSqlite(tx, member, append),
    queueApproval: (projectId, document) =>
      queueDocumentApprovalSqlite(tx, member, append, projectId, document),
    supersedeApprovals: (projectId, issueIds, older: EarlierApproval) =>
      supersedePendingApprovalsSqlite(tx, member, append, projectId, issueIds, older),
  };
}

/** Creates a document in one BEGIN IMMEDIATE transaction. Published events go out only after the commit. */
export function createDocumentSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
  member: Member,
  reference: string,
  input: NewDocumentInput,
) {
  return withSqliteIssueActivity(db, publish, (tx, append) =>
    createDocumentWith(documentWritesSqlite(tx, member, append), member, reference, input),
  );
}

/** Archives, restores or revises a document in one BEGIN IMMEDIATE transaction. */
export function changeDocumentSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
  member: Member,
  reference: string,
  change: DocumentEditInput | boolean,
) {
  return withSqliteIssueActivity(db, publish, (tx, append) =>
    changeDocumentWith(documentWritesSqlite(tx, member, append), member, reference, change),
  );
}
