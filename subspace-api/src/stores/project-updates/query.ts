import { and, asc, desc, eq, gt, lt, or, sql, type SQL } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import type { ProjectUpdatePage, UpdateHealth } from "./contract";

type ProjectUpdates = typeof postgres.projectUpdates | typeof sqlite.projectUpdates;
type Projects = typeof postgres.projects | typeof sqlite.projects;
type Users = typeof postgres.users | typeof sqlite.users;

export function projectUpdateQueries(
  updates: ProjectUpdates,
  projects: Projects,
  users: Users,
  milliseconds = sql`${updates.createdAt}`,
) {
  const scope = (org: string, project: string) =>
    and(eq(updates.organisationId, org), eq(updates.projectId, project));
  const row = (org: string, project: string, id: string) =>
    and(scope(org, project), eq(updates.id, id));
  return {
    scope,
    row,
    order: [desc(milliseconds), asc(updates.id)] as const,
    listWhere: (org: string, project: string, page?: ProjectUpdatePage) => {
      const after = page?.after;
      const afterTime = after ? sql.param(after.createdAt, updates.createdAt) : undefined;
      return and(
        scope(org, project),
        page?.updateId ? eq(updates.id, page.updateId) : undefined,
        after && afterTime
          ? or(
              lt(milliseconds, afterTime),
              and(eq(milliseconds, afterTime), gt(updates.id, after.id)),
            )
          : undefined,
      );
    },
    authorJoin: (org: string) => and(eq(users.organisationId, org), eq(users.id, updates.authorId)),
    remove: (org: string, project: string, id: string) =>
      sql`delete from ${updates} where ${row(org, project, id)}`,
    setProjectHealth: (org: string, project: string, health: UpdateHealth | null) =>
      sql`update ${projects} set ${sql.identifier(projects.health.name)} = ${sql.param(health, projects.health)}
          where ${and(eq(projects.organisationId, org), eq(projects.id, project))}`,
  };
}

export function projectUpdateEditValues(
  change: { body: string; health: UpdateHealth; version: number },
  clock: SQL,
) {
  return {
    body: change.body,
    health: change.health,
    version: change.version,
    updatedAt: clock,
    editedAt: clock,
  };
}
