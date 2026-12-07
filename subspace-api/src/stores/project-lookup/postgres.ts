import { and } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { visibleProjectFilter } from "../../initiative-policy";
import { projects, users } from "../../schema";
import type { InitiativePolicy } from "../initiative-access/policy";
import type { ProjectLookup } from "./lookup";
import { projectLeadJoin, projectScope } from "./query";

/** The project a reference names in the organisation, with its lead in that organisation; `null` when there is none. */
export function lookupProjectPostgres(
  db: EffectPgDatabase,
  organisationId: string,
  reference: string,
  policy: InitiativePolicy | null = null,
) {
  return Effect.gen(function* () {
    const [row] = yield* db
      .select({ project: projects, lead: users })
      .from(projects)
      .innerJoin(users, projectLeadJoin(projects, users))
      .where(
        and(
          projectScope(projects, organisationId, reference),
          visibleProjectFilter(policy, projects.id, projects.initiativeId),
        ),
      );
    return (row ?? null) satisfies ProjectLookup | null;
  });
}
