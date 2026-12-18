import { readProjectSqlite } from "../../projects";
import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type { InitiativePolicy } from "../initiative-access/policy";
import {
  lookupReadableIssueSqlite,
  readableIssueIdsSqlite,
  readableProjectIdsSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import type { DocumentReadStore } from "./contract";
import { documentQueries } from "./queries";

type Db = Pick<SqliteDatabase, "select">;

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/**
 * The SQLite document reads of one caller, on a connection or the caller's transaction. It opens no
 * transaction of its own, so a caller reads them in its snapshot and sees its own writes. Each read
 * takes the caller's initiative scope from that same snapshot.
 */
export function documentReadStoreSqlite(db: Db, member: Member): DocumentReadStore {
  const organisation = canonical(member.organisationId);
  const query = documentQueries(sqlite, organisation);
  const scoped = <A, E>(use: (policy: InitiativePolicy | null) => Effect.Effect<A, E>) =>
    Effect.flatMap(sqliteInitiativeAuthorisation(db).scoped(member), use);
  const visible = (policy: InitiativePolicy | null) =>
    policy
      ? and(
          inArray(
            sqlite.issueDocuments.originalProjectId,
            readableProjectIdsSqlite(member, policy),
          ),
          inArray(sqlite.issueDocuments.issueId, readableIssueIdsSqlite(member, policy)),
        )
      : undefined;
  const documents = () =>
    db
      .select({ doc: sqlite.issueDocuments, rev: sqlite.documentRevisions, author: sqlite.users })
      .from(sqlite.issueDocuments)
      .innerJoin(sqlite.documentRevisions, query.currentRevisionJoin)
      .innerJoin(sqlite.users, query.authorJoin);
  const revisions = (policy: InitiativePolicy | null, documentId: string, number?: number) =>
    db
      .select({ rev: sqlite.documentRevisions, author: sqlite.users })
      .from(sqlite.documentRevisions)
      .innerJoin(sqlite.users, query.revisionAuthorJoin)
      .where(query.revisions(documentId, number, visible(policy)));
  return {
    document: (reference) =>
      scoped((policy) =>
        documents()
          .where(query.document(reference, visible(policy)))
          .pipe(Effect.map(([row]) => row)),
      ),
    projectDocuments: (reference) =>
      scoped((policy) =>
        Effect.gen(function* () {
          const { project } = yield* readProjectSqlite(db, member, reference);
          const rows = yield* db
            .select({
              doc: sqlite.issueDocuments,
              rev: query.documentMetadata,
              author: sqlite.users,
              issueReference: sqlite.issues.identifier,
            })
            .from(sqlite.issueDocuments)
            .innerJoin(
              sqlite.issues,
              and(
                eq(sqlite.issues.id, sqlite.issueDocuments.issueId),
                eq(sqlite.issues.organisationId, sqlite.issueDocuments.organisationId),
              ),
            )
            .innerJoin(sqlite.documentRevisions, query.currentRevisionJoin)
            .innerJoin(sqlite.users, query.authorJoin)
            .where(
              and(
                eq(sqlite.issueDocuments.organisationId, organisation),
                eq(sqlite.issues.projectId, project.id),
                visible(policy),
              ),
            );
          return { projectId: project.id, rows };
        }),
      ),
    issueDocuments: (issueReference, filter) =>
      scoped((policy) =>
        Effect.gen(function* () {
          const issue = yield* lookupReadableIssueSqlite(
            db,
            { organisationId: organisation },
            policy,
            issueReference,
          );
          if (!issue) return undefined;
          const rows = yield* db
            .select({
              doc: sqlite.issueDocuments,
              rev: query.documentMetadata,
              author: sqlite.users,
            })
            .from(sqlite.issueDocuments)
            .innerJoin(sqlite.documentRevisions, query.currentRevisionJoin)
            .innerJoin(sqlite.users, query.authorJoin)
            .where(query.issueDocuments(issue.id, filter, visible(policy)));
          return { issueId: issue.id, rows };
        }),
      ),
    revisions: (documentId, number) => scoped((policy) => revisions(policy, documentId, number)),
    revisionMetadata: (documentId) =>
      scoped((policy) =>
        db
          .select({ rev: query.revisionMetadata, author: sqlite.users })
          .from(sqlite.documentRevisions)
          .innerJoin(sqlite.users, query.revisionAuthorJoin)
          .where(query.revisions(documentId, undefined, visible(policy))),
      ),
  };
}
