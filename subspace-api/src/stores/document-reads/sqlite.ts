import { readProjectSqlite } from "../../projects";
import { sqliteRawLiteralSearch } from "../../db/literal-search";
import { and, inArray } from "drizzle-orm";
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
  const { documents: stored, documentRevisions, issueDocuments, issues, users } = sqlite;
  const scoped = <A, E>(use: (policy: InitiativePolicy | null) => Effect.Effect<A, E>) =>
    Effect.flatMap(sqliteInitiativeAuthorisation(db).scoped(member), use);
  const visible = (policy: InitiativePolicy | null) =>
    policy
      ? and(
          inArray(issueDocuments.originalProjectId, readableProjectIdsSqlite(member, policy)),
          readableIssueExistsSqlite(member, policy, stored.homeIssueId),
        )
      : undefined;
  const documents = () =>
    db
      .select({ doc: query.document, rev: documentRevisions, author: users })
      .from(stored)
      .innerJoin(issueDocuments, query.metadataJoin)
      .innerJoin(documentRevisions, query.currentRevisionJoin)
      .innerJoin(users, query.authorJoin);
  const revisions = (policy: InitiativePolicy | null, documentId: string, number?: number) =>
    db
      .select({ rev: documentRevisions, author: users })
      .from(documentRevisions)
      .innerJoin(users, query.revisionAuthorJoin)
      .where(query.revisions(documentId, number, visible(policy)));
  return {
    document: (reference) =>
      scoped((policy) =>
        documents()
          .where(query.byReference(reference, visible(policy)))
          .pipe(Effect.map(([row]) => row)),
      ),
    projectDocuments: (reference, search, anchor, take) =>
      Effect.gen(function* () {
        const { project, policy } = yield* readProjectSqlite(db, member, reference);
        const created = stored.createdAt;
        const page = query.projectDocuments(
          project.id,
          visible(policy),
          created,
          anchor,
          search ? sqliteRawLiteralSearch(search) : undefined,
        );
        const rows = yield* db
          .select({
            doc: query.document,
            rev: query.documentMetadata,
            author: users,
            issueReference: issues.identifier,
          })
          .from(stored)
          .innerJoin(issueDocuments, query.metadataJoin)
          .innerJoin(issues, query.issueJoin)
          .innerJoin(documentRevisions, query.currentRevisionJoin)
          .innerJoin(users, query.authorJoin)
          .where(page.where)
          .orderBy(...page.order)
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
              doc: query.document,
              rev: query.documentMetadata,
              author: users,
            })
            .from(stored)
            .innerJoin(issueDocuments, query.metadataJoin)
            .innerJoin(documentRevisions, query.currentRevisionJoin)
            .innerJoin(users, query.authorJoin)
            .where(query.issueDocuments(issue.id, filter, visible(policy)));
          return { issueId: issue.id, rows };
        }),
      ),
    revisions: (documentId, number) => scoped((policy) => revisions(policy, documentId, number)),
    revisionMetadata: (documentId) =>
      scoped((policy) =>
        db
          .select({ rev: query.revisionMetadata, author: users })
          .from(documentRevisions)
          .innerJoin(users, query.revisionAuthorJoin)
          .where(query.revisions(documentId, undefined, visible(policy))),
      ),
  };
}
