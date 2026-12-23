import { Effect } from "effect";
import { type SqliteDatabase, sqliteReadSnapshot } from "../../db/sqlite";
import { projects, uploads, users } from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { lookupIssueSqlite } from "../issue-lookup/sqlite";
import { projectIdScope } from "../project-lookup/query";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import { mediaRemovalSqlite } from "../issue-media/sqlite";
import type { MediaReadStore, MediaRow } from "./contract";
import {
  issueMediaFilter,
  mediaProjectVisibilityFilter,
  projectMediaFilter,
  readyMediaFilter,
  uploaderJoin,
} from "./query";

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
        mediaProjectVisibilityFilter(projects, member.organisationId, issue.projectId, policy),
      );
    return visible ? issue : undefined;
  });
}

/** The project under the member's initiative scope, as the project reads resolve it. */
export function readableProjectSqlite(
  db: Pick<SqliteDatabase, "select">,
  member: Member,
  reference: string,
) {
  return Effect.gen(function* () {
    const policy = yield* sqliteInitiativeAuthorisation(db).scoped(member);
    const found = yield* lookupProjectSqlite(db, member.organisationId, reference, policy);
    return found?.project;
  });
}

export function mediaReadStoreSqlite(db: SqliteDatabase): MediaReadStore {
  return {
    projectMedia: (member, reference, filter, read) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          Effect.gen(function* () {
            const project = yield* readableProjectSqlite(tx, member, reference);
            const rows: readonly MediaRow[] = project
              ? yield* tx
                  .select({ upload: uploads, uploader: users })
                  .from(uploads)
                  .innerJoin(users, uploaderJoin(uploads, users))
                  .where(projectMediaFilter(uploads, member.organisationId, project.id, filter))
              : [];
            return yield* read({ project, rows });
          }),
        ),
      ),
    projectFile: (member, id) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          Effect.gen(function* () {
            const [found] = yield* tx
              .select({ upload: uploads, uploader: users })
              .from(uploads)
              .innerJoin(users, uploaderJoin(uploads, users))
              .where(readyMediaFilter(uploads, member.organisationId, id, "project"));
            if (!found?.upload.projectId) return undefined;
            const project = yield* readableProjectSqlite(tx, member, found.upload.projectId);
            return project ? { ...found, project } : undefined;
          }),
        ),
      ),
    issueMedia: (member, reference, filter, read) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          Effect.gen(function* () {
            const issue = yield* readableIssueSqlite(tx, member, reference);
            const rows = issue
              ? yield* tx
                  .select({
                    upload: uploads,
                    uploader: users,
                    projectArchivedAt: projects.archivedAt,
                  })
                  .from(uploads)
                  .innerJoin(users, uploaderJoin(uploads, users))
                  .innerJoin(
                    projects,
                    projectIdScope(projects, member.organisationId, issue.projectId),
                  )
                  .where(issueMediaFilter(uploads, member.organisationId, issue.id, filter))
              : [];
            return yield* read({
              issue,
              rows,
              removal: (target, ids) =>
                rows[0]?.projectArchivedAt
                  ? Effect.succeed(() => "archived" as const)
                  : mediaRemovalSqlite(tx, target, ids),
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
