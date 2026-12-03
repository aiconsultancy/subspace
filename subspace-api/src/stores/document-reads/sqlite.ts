import { and, eq, inArray, isNull } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type { InitiativePolicy } from "../initiative-access/policy";
import {
  readableIssueIdsSqlite,
  readableProjectIdsSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import type { DocumentReadStore } from "./contract";
import { documentReference } from "./policy";
import { visibleIssueSqlite } from "./visible-issue";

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
  const scoped = <A, E>(use: (policy: InitiativePolicy | null) => Effect.Effect<A, E>) =>
    Effect.flatMap(sqliteInitiativeAuthorisation(db).scoped(member), use);
  const visible = (policy: InitiativePolicy | null) =>
    policy
      ? and(
          inArray(
            sqlite.issueDocuments.originalProjectId,
            readableProjectIdsSqlite(db, member, policy),
          ),
          inArray(sqlite.issueDocuments.issueId, readableIssueIdsSqlite(db, member, policy)),
        )
      : undefined;
  const documents = () =>
    db
      .select({ doc: sqlite.issueDocuments, rev: sqlite.documentRevisions, author: sqlite.users })
      .from(sqlite.issueDocuments)
      .innerJoin(
        sqlite.documentRevisions,
        and(
          eq(sqlite.documentRevisions.organisationId, organisation),
          eq(sqlite.documentRevisions.documentId, sqlite.issueDocuments.id),
          eq(sqlite.documentRevisions.number, sqlite.issueDocuments.currentRevision),
        ),
      )
      .innerJoin(
        sqlite.users,
        and(
          eq(sqlite.users.organisationId, organisation),
          eq(sqlite.users.id, sqlite.issueDocuments.authorId),
        ),
      );
  const revisions = (policy: InitiativePolicy | null, documentId: string, number?: number) =>
    db
      .select({ rev: sqlite.documentRevisions, author: sqlite.users })
      .from(sqlite.documentRevisions)
      .innerJoin(
        sqlite.users,
        and(
          eq(sqlite.users.id, sqlite.documentRevisions.authorId),
          eq(sqlite.users.organisationId, organisation),
        ),
      )
      .where(
        and(
          eq(sqlite.documentRevisions.organisationId, organisation),
          eq(sqlite.documentRevisions.documentId, canonical(documentId)),
          number === undefined ? undefined : eq(sqlite.documentRevisions.number, number),
          inArray(
            sqlite.documentRevisions.documentId,
            db
              .select({ id: sqlite.issueDocuments.id })
              .from(sqlite.issueDocuments)
              .where(and(eq(sqlite.issueDocuments.organisationId, organisation), visible(policy))),
          ),
        ),
      );
  return {
    document: (reference) =>
      scoped((policy) => {
        const key = documentReference(reference);
        return documents()
          .where(
            and(
              eq(sqlite.issueDocuments.organisationId, organisation),
              key.kind === "id"
                ? eq(sqlite.issueDocuments.id, canonical(key.value))
                : eq(sqlite.issueDocuments.reference, key.value),
              visible(policy),
            ),
          )
          .pipe(Effect.map(([row]) => row));
      }),
    issueDocuments: (issueReference, filter) =>
      scoped((policy) =>
        Effect.gen(function* () {
          const issue = yield* visibleIssueSqlite(db, member, policy, issueReference);
          if (!issue) return undefined;
          const rows = yield* documents().where(
            and(
              eq(sqlite.issueDocuments.organisationId, organisation),
              eq(sqlite.issueDocuments.issueId, issue.id),
              filter.type ? eq(sqlite.issueDocuments.type, filter.type) : undefined,
              filter.includeArchived ? undefined : isNull(sqlite.issueDocuments.archivedAt),
              visible(policy),
            ),
          );
          return { issueId: issue.id, rows };
        }),
      ),
    revisions: (documentId, number) => scoped((policy) => revisions(policy, documentId, number)),
  };
}
