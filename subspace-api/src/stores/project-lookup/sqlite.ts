import { and } from "drizzle-orm";
import { Effect, Schema } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { cycleStartDays } from "../../schema";
import type { InitiativePolicy } from "../initiative-access/policy";
import { visibleProjectFilter } from "../initiative-access/query";
import type { ProjectLookup } from "./lookup";
import { projectLeadJoin, projectScope } from "./query";

/**
 * The stored cycle settings, decoded to the day names the PostgreSQL row carries. The SQLite
 * column stores JSON text without a database check on its day names, so the store checks them here.
 */
const CycleSettings = Schema.Struct({
  enabled: Schema.Boolean,
  lengthWeeks: Schema.Number,
  startDay: Schema.Literals(cycleStartDays),
  cyclesAhead: Schema.Number,
  carryOver: Schema.Boolean,
});

export function decodeSqliteProject(project: typeof sqlite.projects.$inferSelect) {
  return Schema.decodeUnknownEffect(CycleSettings)(project.cycleSettings).pipe(
    Effect.orDie,
    Effect.map((cycleSettings) => ({ ...project, cycleSettings })),
  );
}

/** The same project and lead as `lookupProjectPostgres`, read from the SQLite schema. */
export function lookupProjectSqlite(
  db: Pick<SqliteDatabase, "select">,
  organisationId: string,
  reference: string,
  policy: InitiativePolicy | null = null,
) {
  return Effect.gen(function* () {
    const [row] = yield* db
      .select({ project: sqlite.projects, lead: sqlite.users })
      .from(sqlite.projects)
      .innerJoin(sqlite.users, projectLeadJoin(sqlite.projects, sqlite.users))
      .where(
        and(
          projectScope(sqlite.projects, organisationId, reference),
          visibleProjectFilter(policy, sqlite.projects.id, sqlite.projects.initiativeId),
        ),
      );
    if (!row) return null;
    return {
      project: yield* decodeSqliteProject(row.project),
      lead: row.lead,
    } satisfies ProjectLookup;
  });
}
