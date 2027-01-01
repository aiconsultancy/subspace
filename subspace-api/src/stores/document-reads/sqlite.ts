import { readProjectSqlite } from "../../projects";
import { and, type SQL } from "drizzle-orm";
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
import { issueDocumentVisible } from "../documents/issue-home";
import { documentDialect, documentRevisionReadsSqlite } from "../documents/sqlite";
import type { DocumentReadStore } from "./contract";
import { documentQueries } from "./queries";

type Db = Pick<SqliteDatabase, "select">;

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/**
 * The SQLite document reads of one caller, on a connection or the caller's transaction. It opens no
 * transaction of its own, so a caller reads them in its snapshot and sees its own writes. Each read
 * takes the caller's initiative scope from that same snapshot. A supplied policy must belong to it;
 * omit it on other reads.
 */
export function documentReadStoreSqlite(
  db: Db,
  member: Member,
  snapshotPolicy?: InitiativePolicy | null,
): DocumentReadStore {
  const organisation = canonical(member.organisationId);
  const query = documentQueries(sqlite, organisation, documentDialect);
  const {
    documents: stored,
    documentRevisions,
    issueDocuments,
    issues,
    projectDocumentTypes,
    users,
  } = sqlite;
  const scoped = <A, E>(use: (policy: InitiativePolicy | null) => Effect.Effect<A, E>) =>
    snapshotPolicy === undefined
      ? Effect.flatMap(sqliteInitiativeAuthorisation(db).scoped(member), use)
      : use(snapshotPolicy);
  const visible = (policy: InitiativePolicy | null) =>
    policy
      ? issueDocumentVisible(
          { issueDocuments },
          readableProjectIdsSqlite(member, policy),
          readableIssueExistsSqlite(member, policy, stored.homeIssueId),
        )
      : undefined;
  /** Each document with its issue and current revision. Lists leave out the text. */
  const documents = <R extends typeof documentRevisions | typeof query.documentMetadata>(
    rev: R,
    where: SQL | undefined,
  ) =>
    db
      .select({
        doc: query.document,
        rev,
        author: users,
        documentType: projectDocumentTypes,
        issueReference: issues.identifier,
      })
      .from(stored)
      .innerJoin(issueDocuments, query.metadataJoin)
      .innerJoin(issues, query.issueJoin)
      .innerJoin(users, query.authorJoin)
      // CROSS JOIN starts from the documents, so SQLite never reads every revision.
      .crossJoin(documentRevisions)
      .leftJoin(projectDocumentTypes, query.typeJoin)
      .where(and(query.currentRevision, where));
  const revisions = (policy: InitiativePolicy | null, documentId: string, number?: number) =>
    db
      .select({ rev: documentRevisions, author: users })
      .from(documentRevisions)
      .innerJoin(users, query.revisionAuthorJoin)
      .where(query.revisions(documentId, number, visible(policy)));
  return {
    issue: (reference) =>
      scoped((policy) =>
        lookupReadableIssueSqlite(db, { organisationId: organisation }, policy, reference),
      ),
    document: (reference) =>
      scoped((policy) =>
        documents(documentRevisions, query.byReference(reference, visible(policy))).pipe(
          Effect.map(([row]) => row),
        ),
      ),
    projectDocuments: (reference, search, anchor, take) =>
      Effect.gen(function* () {
        const { project, policy } = yield* readProjectSqlite(db, member, reference, snapshotPolicy);
        const rows = yield* documents(
          query.documentMetadata,
          query.projectDocuments(project.id, visible(policy), anchor, search),
        )
          .orderBy(...query.newestFirst)
          .limit(take);
        return { rows };
      }),
    issueDocuments: (issueId, filter, page) =>
      scoped((policy) => {
        const rows = documents(
          query.documentMetadata,
          query.issueDocuments(issueId, filter, visible(policy), page?.after),
        );
        return page ? rows.orderBy(...query.newestFirst).limit(page.take) : rows;
      }),
    revisions: (documentId, number) => scoped((policy) => revisions(policy, documentId, number)),
    revisionMetadata: (documentId) =>
      scoped((policy) =>
        db
          .select({ rev: query.revisionMetadata, author: users })
          .from(documentRevisions)
          .innerJoin(users, query.revisionAuthorJoin)
          .where(query.revisions(documentId, undefined, visible(policy))),
      ),
    history: documentRevisionReadsSqlite(db, member),
  };
}
