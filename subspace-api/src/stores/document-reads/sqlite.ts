import { readProjectSqlite } from "../../projects";
import { sqliteRawLiteralSearch } from "../../db/literal-search";
import { and, eq, inArray, gt, lt, desc, or } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type { InitiativePolicy } from "../initiative-access/policy";
import {
  lookupReadableIssueSqlite,
  readableIssueExistsSqlite,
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
          readableIssueExistsSqlite(member, policy, sqlite.issueDocuments.issueId),
        )
      : undefined;
  const documents = () =>
    db
      .select({ doc: sqlite.issueDocuments, rev: sqlite.issueDocumentRevisions, author: sqlite.users })
      .from(sqlite.issueDocuments)
      .innerJoin(sqlite.issueDocumentRevisions, query.currentRevisionJoin)
      .innerJoin(sqlite.users, query.authorJoin);
  const revisions = (policy: InitiativePolicy | null, documentId: string, number?: number) =>
    db
      .select({ rev: sqlite.issueDocumentRevisions, author: sqlite.users })
      .from(sqlite.issueDocumentRevisions)
      .innerJoin(sqlite.users, query.revisionAuthorJoin)
      .where(query.revisions(documentId, number, visible(policy)));
  return {
    document: (reference) =>
      scoped((policy) =>
        documents()
          .where(query.document(reference, visible(policy)))
          .pipe(Effect.map(([row]) => row)),
      ),
    projectDocuments: (reference, search, anchor, take) =>
      Effect.gen(function* () {
        const { project, policy } = yield* readProjectSqlite(db, member, reference);
        const created = sqlite.issueDocuments.createdAt;
        const after = anchor?.createdAt;
        const matches = sqliteRawLiteralSearch(search);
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
          .innerJoin(sqlite.issueDocumentRevisions, query.currentRevisionJoin)
          .innerJoin(sqlite.users, query.authorJoin)
          .where(
            and(
              eq(sqlite.issueDocuments.organisationId, organisation),
              eq(sqlite.issues.projectId, project.id),
              visible(policy),
              anchor && after
                ? or(
                    lt(created, after),
                    and(eq(created, after), gt(sqlite.issueDocuments.id, anchor.id)),
                  )
                : undefined,
              search
                ? or(
                    matches(sqlite.issueDocumentRevisions.title),
                    matches(sqlite.issueDocuments.reference),
                    matches(sqlite.issues.identifier),
                    matches(sqlite.issueDocuments.subtype),
                    matches(sqlite.issueDocuments.type),
                  )
                : undefined,
            ),
          )
          .orderBy(desc(created), sqlite.issueDocuments.id)
          .limit(take);
        return { rows };
      }),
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
            .innerJoin(sqlite.issueDocumentRevisions, query.currentRevisionJoin)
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
          .from(sqlite.issueDocumentRevisions)
          .innerJoin(sqlite.users, query.revisionAuthorJoin)
          .where(query.revisions(documentId, undefined, visible(policy))),
      ),
  };
}
