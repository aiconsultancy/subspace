import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import { localMedia } from "../../issue-media";
import type { Member } from "../../identity";
import { readProjectForWrite } from "../../projects";
import { documentCounters, documentRevisions, issueDocuments, issues } from "../../schema";
import { decisionWritesPostgres } from "../decision-writes/postgres";
import {
  supersedePendingApprovalsWith,
  queueDocumentApprovalWith,
} from "../decision-writes/policy";
import { documentReadStorePostgres } from "../document-reads/postgres";
import { visibleIssuePostgres } from "../document-reads/visible-issue";
import { postgresInitiativeAuthorisation } from "../initiative-access/postgres";
import { humanApprovalStorePostgres } from "../human-approvals/postgres";
import { issueActivityInput } from "../issue-activity/activity";
import { appendPostgresIssueActivity } from "../issue-activity/postgres";
import { lookupDocumentTypePostgres } from "../document-types/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import type { DocumentWriteStore } from "./contract";

type Db = (typeof Database)["Service"];

/**
 * The PostgreSQL document write statements for one caller. The caller's transaction supplies the
 * organisation lock and the snapshot its reads see, and each write re-reads the caller inside it.
 */
export function documentWritesPostgres(db: Db, member: Member): DocumentWriteStore {
  const org = member.organisationId;
  return {
    documents: documentReadStorePostgres(db, member),
    issue: (reference) =>
      Effect.flatMap(postgresInitiativeAuthorisation(db).scoped(member), (policy) =>
        visibleIssuePostgres(db, member, policy, reference),
      ),
    writableProject: (projectId) =>
      readProjectForWrite(db, member, projectId).pipe(Effect.map(({ project }) => project)),
    project: (reference) =>
      lookupProjectPostgres(db, org, reference).pipe(Effect.map((row) => row?.project)),
    documentType: lookupDocumentTypePostgres(db),
    media: (issueId, body) => localMedia(db, member, issueId, body, true),
    nextDocumentNumber: (projectId) =>
      db
        .insert(documentCounters)
        .values({ organisationId: org, projectId, number: 1 })
        .onConflictDoUpdate({
          target: [documentCounters.organisationId, documentCounters.projectId],
          set: { number: sql`${documentCounters.number} + 1` },
          setWhere: sql`${documentCounters.number} < 2147483647`,
        })
        .returning()
        .pipe(Effect.map(([counter]) => counter?.number)),
    insertDocument: (values) =>
      db
        .insert(issueDocuments)
        .values(values)
        .returning()
        .pipe(Effect.map(([row]) => row)),
    insertRevision: (values) =>
      db
        .insert(documentRevisions)
        .values(values)
        .returning()
        .pipe(Effect.map(([row]) => row)),
    updateDocument: (documentId, change) =>
      db
        .update(issueDocuments)
        .set({ ...change, updatedAt: sql`now()` })
        .where(and(eq(issueDocuments.organisationId, org), eq(issueDocuments.id, documentId)))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    touchIssue: (issueId) =>
      db
        .update(issues)
        .set({ lastActivityAt: sql`greatest(${issues.lastActivityAt}, now())` })
        .where(and(eq(issues.organisationId, org), eq(issues.id, issueId)))
        .pipe(Effect.asVoid),
    recordActivity: (issueId, kind, data) =>
      appendPostgresIssueActivity(db, issueActivityInput(member, issueId, kind, data)).pipe(
        Effect.asVoid,
      ),
    approvals: humanApprovalStorePostgres(db, member),
    queueApproval: (projectId, document) =>
      // The nested transaction is a savepoint, as the approval proposal has always run.
      db.transaction((tx) =>
        queueDocumentApprovalWith(decisionWritesPostgres(tx, member), member, projectId, document),
      ),
    supersedeApprovals: (projectId, issueIds, older) =>
      supersedePendingApprovalsWith(
        decisionWritesPostgres(db, member),
        member,
        projectId,
        issueIds,
        older,
      ),
  };
}
