import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import { localMedia } from "../../issue-media";
import type { Member } from "../../identity";
import { readProjectForWrite } from "../../projects";
import { documentCounters, documents, issueDocuments } from "../../schema";
import { documentInsertsPostgres } from "../documents/postgres";
import { decisionWritesPostgres } from "../decision-writes/postgres";
import { supersedePendingApprovalsWith } from "../decision-writes/supersession";
import { queueDocumentApprovalWith } from "../decision-writes/creation";
import { documentReadStorePostgres } from "../document-reads/postgres";
import {
  lookupReadableIssuePostgres,
  postgresInitiativeAuthorisation,
} from "../initiative-access/postgres";
import { humanApprovalStorePostgres } from "../human-approvals/postgres";
import { issueActivityInput } from "../issue-activity/activity";
import { appendPostgresIssueActivity, touchIssuePostgres } from "../issue-activity/postgres";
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
        lookupReadableIssuePostgres(db, member, policy, reference),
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
    ...documentInsertsPostgres(db, member),
    insertMetadata: (values) =>
      db
        .insert(issueDocuments)
        .values(values)
        .returning()
        .pipe(Effect.map(([row]) => row!)),
    updateDocument: (documentId, { currentRevision, archivedAt }) =>
      Effect.gen(function* () {
        yield* db
          .update(documents)
          .set({ revisionNumber: currentRevision, version: currentRevision, archivedAt })
          .where(and(eq(documents.organisationId, org), eq(documents.id, documentId)));
        const [row] = yield* db
          .update(issueDocuments)
          .set({ updatedAt: sql`now()` })
          .where(and(eq(issueDocuments.organisationId, org), eq(issueDocuments.id, documentId)))
          .returning({ updatedAt: issueDocuments.updatedAt });
        return row!.updatedAt;
      }),
    touchIssue: (issueId) => touchIssuePostgres(db, org, issueId),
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
