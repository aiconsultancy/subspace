import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type * as sqlite from "../db/sqlite-schema";
import type * as postgres from "../schema";

type Tables = Pick<typeof postgres | typeof sqlite, "projectRepositories" | "projects">;

/** Poll all active mappings, or list enabled checkouts in the authorised initiatives. */
export function mappedRepositoriesQuery(
  { projectRepositories, projects }: Tables,
  organisationId: string,
  checkoutInitiativeIds?: string[],
) {
  return sql`select distinct ${projectRepositories.repository} as repository
    from ${projectRepositories}
    inner join ${projects} on ${and(
      eq(projects.id, projectRepositories.projectId),
      eq(projects.organisationId, projectRepositories.organisationId),
      isNull(projects.archivedAt),
    )}
    where ${and(
      eq(projectRepositories.organisationId, organisationId),
      checkoutInitiativeIds
        ? and(
            eq(projectRepositories.fleetCheckoutEnabled, true),
            inArray(projects.initiativeId, checkoutInitiativeIds),
          )
        : undefined,
    )}
    ${checkoutInitiativeIds ? sql`order by ${projectRepositories.repository}` : sql``}`;
}
