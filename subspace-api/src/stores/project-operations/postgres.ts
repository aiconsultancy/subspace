import { and, eq, type SQL } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { projects, users } from "../../schema";
import type { ProjectLookup } from "../project-lookup/lookup";
import { projectLeadJoin } from "../project-lookup/query";
import { takeIssueNumberWith } from "./counter";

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
      .innerJoin(users, projectLeadJoin(projects, users))
      .where(and(eq(projects.organisationId, organisationId), visible));
    return rows satisfies ProjectLookup[];
  });
}

export function takeIssueNumberPostgres(
  db: Pick<EffectPgDatabase, "execute">,
  organisationId: string,
  projectId: string,
) {
  return takeIssueNumberWith(
    (statement) => db.execute(statement, "objects"),
    projects,
    organisationId,
    projectId,
  );
}
