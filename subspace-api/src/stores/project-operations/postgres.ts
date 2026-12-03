import { and, eq, sql, type SQL } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { projects, users } from "../../schema";
import type { ProjectLookup } from "../project-lookup/lookup";
import type { IssueNumberRow } from "./counter";

/** Every project of the organisation with its lead, as the PostgreSQL project list has always read them. */
export function listProjectRowsPostgres(
  db: EffectPgDatabase,
  organisationId: string,
  visible?: SQL,
) {
  return Effect.gen(function* () {
    const rows = yield* db
      .select({ project: projects, lead: users })
      .from(projects)
      .innerJoin(
        users,
        and(eq(projects.leadId, users.id), eq(projects.organisationId, users.organisationId)),
      )
      .where(and(eq(projects.organisationId, organisationId), visible));
    return rows satisfies ProjectLookup[];
  });
}

/** Advances the project's counter in one UPDATE ... RETURNING, inside the caller's transaction. */
export function takeIssueNumberPostgres(
  db: EffectPgDatabase,
  organisationId: string,
  projectId: string,
) {
  return Effect.gen(function* () {
    const rows = yield* db
      .update(projects)
      .set({ nextIssueNumber: sql`${projects.nextIssueNumber} + 1` })
      .where(and(eq(projects.organisationId, organisationId), eq(projects.id, projectId)))
      .returning({ nextIssueNumber: projects.nextIssueNumber });
    return rows satisfies IssueNumberRow[];
  });
}
