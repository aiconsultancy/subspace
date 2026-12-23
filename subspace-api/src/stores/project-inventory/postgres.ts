import { directorySearch, postgresLiteralSearch } from "../../db/literal-search";
import { and, eq } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { cycles, states, users } from "../../schema";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import { cycleQuery } from "./cycles";
import type { InventoryFilters, ProjectInventory } from "./policy";

export function projectInventoryPostgres(
  db: EffectPgDatabase,
  filters: InventoryFilters = {},
): ProjectInventory {
  return {
    project: (org, reference) => lookupProjectPostgres(db, org, reference, filters.policy),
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
