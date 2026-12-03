import { and, eq, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { ProjectLookup } from "../project-lookup/lookup";
import { decodeSqliteProject } from "../project-lookup/sqlite";
import type { IssueNumberRow } from "./counter";

type SqliteReader = Pick<SqliteDatabase, "select">;
type SqliteWriter = Pick<SqliteDatabase, "update">;

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/** Every project of the organisation with its lead, read from the SQLite schema. */
export function listProjectRowsSqlite(db: SqliteReader, organisationId: string, visible?: SQL) {
  return Effect.gen(function* () {
    const rows = yield* db
      .select({ project: sqlite.projects, lead: sqlite.users })
      .from(sqlite.projects)
      .innerJoin(
        sqlite.users,
        and(
          eq(sqlite.projects.leadId, sqlite.users.id),
          eq(sqlite.projects.organisationId, sqlite.users.organisationId),
        ),
      )
      .where(and(eq(sqlite.projects.organisationId, canonical(organisationId)), visible));
    return yield* Effect.forEach(rows, ({ project, lead }) =>
      Effect.map(decodeSqliteProject(project), (decoded): ProjectLookup => ({
        project: decoded,
        lead,
      })),
    );
  });
}

/** Advances the project's counter in one UPDATE ... RETURNING, inside the caller's transaction. */
export function takeIssueNumberSqlite(db: SqliteWriter, organisationId: string, projectId: string) {
  return Effect.gen(function* () {
    const rows = yield* db
      .update(sqlite.projects)
      .set({ nextIssueNumber: sql`${sqlite.projects.nextIssueNumber} + 1` })
      .where(
        and(
          eq(sqlite.projects.organisationId, canonical(organisationId)),
          eq(sqlite.projects.id, canonical(projectId)),
        ),
      )
      .returning({ nextIssueNumber: sqlite.projects.nextIssueNumber });
    return rows satisfies IssueNumberRow[];
  });
}
