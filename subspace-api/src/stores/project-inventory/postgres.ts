import { and, eq } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { cycles, states, users } from "../../schema";
import { lookupProjectPostgres } from "../project-lookup/postgres";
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
    users: (org) =>
      db
        .select()
        .from(users)
        .where(and(eq(users.organisationId, org), eq(users.active, true))),
    cycles: (org, projectId) =>
      db
        .select()
        .from(cycles)
        .where(
          and(
            eq(cycles.organisationId, org),
            projectId ? eq(cycles.projectId, projectId) : undefined,
            filters.cycle,
          ),
        ),
  };
}
