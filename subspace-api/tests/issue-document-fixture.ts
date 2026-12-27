import { Effect } from "effect";
import type { Database } from "../src/db";
import type { SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import * as postgres from "../src/schema";

type IssueDocumentFixture = typeof postgres.issueDocuments.$inferInsert & {
  issueId: string;
  authorId: string;
  currentRevision?: number;
  documentTypeId?: string | null;
  createdAt?: Date;
  archivedAt?: Date | null;
};

function rows(input: IssueDocumentFixture | IssueDocumentFixture[]) {
  const fixtures = Array.isArray(input) ? input : [input];
  const pairs = fixtures.map(
    ({
      issueId,
      authorId,
      currentRevision = 1,
      documentTypeId,
      createdAt,
      archivedAt,
      ...metadata
    }) => ({
      metadata,
      document: {
        id: metadata.id,
        organisationId: metadata.organisationId,
        homeIssueId: issueId,
        authorId,
        version: currentRevision,
        revisionNumber: currentRevision,
        typeId: documentTypeId,
        createdAt,
        archivedAt,
      },
    }),
  );
  return {
    documents: pairs.map(({ document }) => document),
    metadata: pairs.map(({ metadata }) => metadata),
  };
}

export function insertIssueDocumentsPostgres(
  db: Pick<(typeof Database)["Service"], "insert">,
  input: IssueDocumentFixture | IssueDocumentFixture[],
) {
  const fixtures = rows(input);
  return db
    .insert(postgres.documents)
    .values(fixtures.documents)
    .pipe(Effect.andThen(db.insert(postgres.issueDocuments).values(fixtures.metadata)));
}

export function insertIssueDocumentsSqlite(
  db: Pick<SqliteDatabase, "insert">,
  input: IssueDocumentFixture | IssueDocumentFixture[],
) {
  const fixtures = rows(input);
  return db
    .insert(sqlite.documents)
    .values(fixtures.documents)
    .pipe(Effect.andThen(db.insert(sqlite.issueDocuments).values(fixtures.metadata)));
}
