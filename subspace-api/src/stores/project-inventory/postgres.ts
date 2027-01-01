import { directorySearch, postgresLiteralSearch } from "../../db/literal-search";
import { and, count, eq, inArray } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { visibleProjectFilter } from "../../initiative-policy";
import { cycles, projects, states, users } from "../../schema";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import { cycleMatches, cycleQuery } from "./cycles";
import type { InventoryFilters, ProjectInventory } from "./policy";

export function projectInventoryPostgres(
  db: EffectPgDatabase,
  filters: InventoryFilters = {},
): ProjectInventory {
  return {
    project: (org, reference) => lookupProjectPostgres(db, org, reference, filters.policy),
    projectsByKey: (org, keys, policy) =>
      db
        .select({ id: projects.id, initiativeId: projects.initiativeId })
        .from(projects)
        .where(
          and(
            eq(projects.organisationId, org),
            inArray(projects.key, keys),
            visibleProjectFilter(policy, projects.id, projects.initiativeId),
          ),
        ),
    states: (org, projectId) =>
      db
        .select()
        .from(states)
        .where(and(eq(states.organisationId, org), eq(states.projectId, projectId))),
    users: (org, q) =>
      db
        .select()
        .from(users)
        .where(
          and(
            eq(users.organisationId, org),
            eq(users.active, true),
            directorySearch(users, postgresLiteralSearch, q),
          ),
        ),
    cycleCount: (org, scope) =>
      db
        .select({ total: count() })
        .from(cycles)
        .where(cycleMatches(cycles, org, filters.cycle, scope)),
    cycles: (org, filter) => {
      const query = cycleQuery(cycles, org, filters.cycle, filter);
      return db
        .select()
        .from(cycles)
        .where(query.where)
        .orderBy(query.order, cycles.id)
        .limit(filter.limit + 1);
    },
  };
}
