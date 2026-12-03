import { and, eq, or } from "drizzle-orm";
import { Effect } from "effect";
import { type SqliteDatabase, sqliteReadSnapshot } from "../../db/sqlite";
import { projects, uploads, users } from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import {
  sqliteInitiativeAuthorisation,
  visibleProjectFilterSqlite,
} from "../initiative-access/sqlite";
import { lookupIssueSqlite } from "../issue-lookup/sqlite";
import { mediaRemovalSqlite } from "../issue-media/sqlite";
import type { MediaReadStore, MediaRow } from "./contract";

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
          visibleProjectFilterSqlite(policy, projects.initiativeId),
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
                  .innerJoin(
                    users,
                    and(
                      eq(users.organisationId, member.organisationId),
                      eq(users.id, uploads.uploadedById),
                    ),
                  )
                  .where(
                    and(
                      eq(uploads.organisationId, member.organisationId),
                      eq(uploads.issueId, issue.id),
                      filter.kind === "all" ? undefined : eq(uploads.kind, filter.kind),
                      eq(uploads.state, filter.state),
                    ),
                  )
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
        .where(
          and(
            eq(uploads.organisationId, organisationId),
            eq(uploads.id, id.toLowerCase()),
            kind ? eq(uploads.kind, kind) : or(eq(uploads.kind, "image"), eq(uploads.kind, "file")),
            eq(uploads.state, "ready"),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    readableIssue: (member, reference) =>
      sqliteReadSnapshot(db.transaction((tx) => readableIssueSqlite(tx, member, reference))),
    scopedAccess: (member) =>
      sqliteInitiativeAuthorisation(db)
        .scoped(member)
        .pipe(Effect.map((policy) => policy !== null)),
  };
}
