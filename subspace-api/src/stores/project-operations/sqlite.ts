import { and, eq, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { ProjectLookup } from "../project-lookup/lookup";
import { decodeSqliteProject } from "../project-lookup/sqlite";
import { takeIssueNumberWith } from "./counter";

type SqliteReader = Pick<SqliteDatabase, "select">;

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

export function takeIssueNumberSqlite(
  db: Pick<SqliteDatabase, "all">,
  organisationId: string,
  projectId: string,
) {
  return takeIssueNumberWith(
    (statement) => db.all(statement),
    sqlite.projects,
    organisationId,
    projectId,
  );
}
