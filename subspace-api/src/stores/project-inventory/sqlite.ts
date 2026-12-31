import { directorySearch, sqliteRawLiteralSearch } from "../../db/literal-search";
import { and, count, eq, inArray } from "drizzle-orm";
import type { SqliteDatabase } from "../../db/sqlite";
import { cycles, projects, states, users } from "../../db/sqlite-schema";
import { visibleProjectFilter } from "../initiative-access/query";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import { cycleMatches, cycleQuery } from "./cycles";
import type { InventoryFilters, ProjectInventory } from "./policy";

export function projectInventorySqlite(
  db: Pick<SqliteDatabase, "select">,
  filters: InventoryFilters = {},
): ProjectInventory {
  return {
    project: (org, reference) => lookupProjectSqlite(db, org, reference, filters.policy),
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
    users: (org, q) =>
      db
        .select()
        .from(users)
        .where(
          and(
            eq(users.organisationId, org),
            eq(users.active, true),
            directorySearch(users, sqliteRawLiteralSearch, q),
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
