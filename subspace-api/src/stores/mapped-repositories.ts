import { and, eq, isNull, sql } from "drizzle-orm";
import type * as sqlite from "../db/sqlite-schema";
import type * as postgres from "../schema";

type Tables = Pick<typeof postgres | typeof sqlite, "projectRepositories" | "projects">;

/** Poll all active project repository mappings. */
export function mappedRepositoriesQuery(
  { projectRepositories, projects }: Tables,
  organisationId: string,
) {
  return sql`select distinct ${projectRepositories.repository} as repository
    from ${projectRepositories}
    inner join ${projects} on ${and(
      eq(projects.id, projectRepositories.projectId),
      eq(projects.organisationId, projectRepositories.organisationId),
      isNull(projects.archivedAt),
    )}
    where ${eq(projectRepositories.organisationId, organisationId)}`;
}
