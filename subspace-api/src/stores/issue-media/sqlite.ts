import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { sqliteReferenceIds } from "../../db/reference-ids";
import type { SqliteDatabase } from "../../db/sqlite";
import { comments, documentRevisions, documents, uploads } from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { type IssueForMediaRemoval, localMediaWith, mediaRemovalWith } from "../../issue-media";
import { issueMediaQueries } from "./query";

const media = issueMediaQueries(
  { uploads, comments, documents, documentRevisions },
  uploads.id,
  // The pinned locale folds İ to i and K to k. Neither reference prefix nor UUID can contain k.
  (body, target) => sql`instr(lower(replace(${body}, 'İ', 'i')), ${target}) > 0`,
  sqliteReferenceIds,
);

/** Run this on the write transaction when deciding whether to remove an upload. */
export function mediaRemovalSqlite(
  db: Pick<SqliteDatabase, "select">,
  issue: IssueForMediaRemoval,
  ids: readonly string[],
) {
  return mediaRemovalWith(issue, ids, (ids) =>
    db
      .select({ id: uploads.id })
      .from(uploads)
      .where(media.linkedUploads(issue, sql`${issue.description}`, ids)),
  );
}

type Reader = Pick<SqliteDatabase, "select">;
type Reading = Pick<Member, "organisationId">;

/** Strict validation uses the caller's SQLite write transaction rather than a row lock. */
export function localMediaByBodySqlite(
  db: Reader,
  member: Reading,
  issueId: string,
  bodies: readonly (string | null | undefined)[],
  strict = false,
) {
  return localMediaWith(
    (ids) =>
      db
        .select()
        .from(uploads)
        .where(media.readyUploads(member.organisationId, issueId, ids))
        .orderBy(uploads.id),
    bodies,
    strict,
  );
}

export const localMediaSqlite = (
  db: Reader,
  member: Reading,
  issueId: string,
  body?: string | null,
  strict = false,
) => Effect.map(localMediaByBodySqlite(db, member, issueId, [body], strict), ([files]) => files!);
