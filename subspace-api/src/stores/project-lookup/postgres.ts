import { and, eq } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { visibleProjectFilter } from "../../initiative-policy";
import { projects, users } from "../../schema";
import type { InitiativePolicy } from "../initiative-access/policy";
import { type ProjectLookup, projectReference } from "./lookup";

/** The organisation boundary and the project reference, shared by every PostgreSQL read or write that scopes a project. */
export const projectScope = (organisationId: string, reference: string) => {
  const named = projectReference(reference);
  return and(
    eq(projects.organisationId, organisationId),
    named.kind === "id" ? eq(projects.id, named.id) : eq(projects.key, named.key),
  );
};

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
      .innerJoin(
        users,
        and(eq(projects.leadId, users.id), eq(projects.organisationId, users.organisationId)),
      )
      .where(
        and(
          projectScope(organisationId, reference),
          visibleProjectFilter(policy, projects.initiativeId),
        ),
      );
    return (row ?? null) satisfies ProjectLookup | null;
  });
}
