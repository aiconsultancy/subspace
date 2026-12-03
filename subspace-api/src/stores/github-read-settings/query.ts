import { and, eq, inArray, isNull } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { InitiativePolicy } from "../initiative-access/policy";
import { visibleProjectFilter } from "../initiative-access/query";

type RepositoryTables = Pick<typeof postgres | typeof sqlite, "projectRepositories" | "projects">;

/** The project rules shared by repository listings and repository references. */
export function githubProjectQueries({ projectRepositories, projects }: RepositoryTables) {
  return {
    projectJoin: (organisationId: string) =>
      and(
        eq(projects.organisationId, organisationId),
        eq(projects.id, projectRepositories.projectId),
      ),
    projectsForRepository: (
      organisationId: string,
      repository: string,
      includeArchived: boolean,
      policy: InitiativePolicy | null,
    ) =>
      and(
        eq(projectRepositories.organisationId, organisationId),
        eq(projectRepositories.repository, repository),
        visibleProjectFilter(policy, projects.initiativeId),
        includeArchived ? undefined : isNull(projects.archivedAt),
      ),
    referencesForRepositories: (organisationId: string, repositories: readonly string[]) =>
      and(
        eq(projectRepositories.organisationId, organisationId),
        inArray(projectRepositories.repository, [...repositories]),
        isNull(projects.archivedAt),
      ),
  };
}
