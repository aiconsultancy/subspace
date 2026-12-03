import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { type SqliteDatabase, sqliteReadSnapshot } from "../../db/sqlite";
import { projects, uploads, users } from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { visibleProjectFilter } from "../initiative-access/query";
import { lookupIssueSqlite } from "../issue-lookup/sqlite";
import { mediaRemovalSqlite } from "../issue-media/sqlite";
import type { MediaReadStore, MediaRow } from "./contract";
import { issueMediaFilter, readyMediaFilter, uploaderJoin } from "./query";

/** An issue is readable when no initiative scope applies, or its project is visible to the member. */
export function readableIssueSqlite(
  db: Pick<SqliteDatabase, "select">,
  member: Member,
  reference: string,
) {
  return Effect.gen(function* () {
    const issue = yield* lookupIssueSqlite(db, member.organisationId, reference);
    if (!issue) return undefined;
    const policy = yield* sqliteInitiativeAuthorisation(db).scoped(member);
    if (!policy) return issue;
    const [visible] = yield* db
      .select({ id: projects.id })
      .from(projects)
      .where(
        and(
          eq(projects.organisationId, member.organisationId),
          eq(projects.id, issue.projectId),
          visibleProjectFilter(policy, projects.initiativeId),
        ),
      );
    return visible ? issue : undefined;
  });
}

export function mediaReadStoreSqlite(db: SqliteDatabase): MediaReadStore {
  return {
    issueMedia: (member, reference, filter, read) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          Effect.gen(function* () {
            const issue = yield* readableIssueSqlite(tx, member, reference);
            const rows: readonly MediaRow[] = issue
              ? yield* tx
                  .select({ upload: uploads, uploader: users })
                  .from(uploads)
                  .innerJoin(users, uploaderJoin(uploads, users))
                  .where(issueMediaFilter(uploads, member.organisationId, issue.id, filter))
              : [];
            return yield* read({
              issue,
              rows,
              removal: (target, ids) => mediaRemovalSqlite(tx, target, ids),
            });
          }),
        ),
      ),
    readyMedia: (organisationId, id, kind) =>
      db
        .select()
        .from(uploads)
        .where(readyMediaFilter(uploads, organisationId, id, kind))
        .pipe(Effect.map(([row]) => row)),
    readableIssue: (member, reference) =>
      sqliteReadSnapshot(db.transaction((tx) => readableIssueSqlite(tx, member, reference))),
    scopedAccess: (member) =>
      sqliteInitiativeAuthorisation(db)
        .scoped(member)
        .pipe(Effect.map((policy) => policy !== null)),
  };
}
