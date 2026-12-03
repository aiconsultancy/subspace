import { and, eq } from "drizzle-orm";
import type { SqliteDatabase } from "../../db/sqlite";
import { cycles, states, users } from "../../db/sqlite-schema";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import type { InventoryFilters, ProjectInventory } from "./policy";

export function projectInventorySqlite(
  db: Pick<SqliteDatabase, "select">,
  filters: InventoryFilters = {},
): ProjectInventory {
  return {
    project: (org, reference) => lookupProjectSqlite(db, org, reference, filters.policy),
    states: (org, projectId) =>
      db
        .select({
          id: states.id,
          organisationId: states.organisationId,
          projectId: states.projectId,
          name: states.name,
          type: states.type,
          position: states.position,
          isDefault: states.isDefault,
        })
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
