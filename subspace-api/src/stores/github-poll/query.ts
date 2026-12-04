import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

type Tables = Pick<
  typeof postgres | typeof sqlite,
  "projectRepositories" | "projects" | "githubPollCheckpoints" | "pullRequests" | "pullRequestLinks"
>;

/** The polling and status scopes; status does not apply polling's archived-project filter. */
export function pollQueries({
  projectRepositories,
  projects,
  githubPollCheckpoints,
  pullRequests,
  pullRequestLinks,
}: Tables) {
  const repositories = (org: string) => eq(projectRepositories.organisationId, org);
  const visibleRepositories = (org: string, visible?: SQL) =>
    and(repositories(org), visible ? inArray(projectRepositories.projectId, visible) : undefined);
  const visiblePullRequests = (org: string, visible?: SQL) =>
    and(
      eq(pullRequests.organisationId, org),
      visible
        ? sql`exists (select 1 from ${pullRequestLinks} where ${and(
            eq(pullRequestLinks.organisationId, org),
            eq(pullRequestLinks.pullRequestId, pullRequests.id),
            eq(pullRequestLinks.active, true),
            inArray(pullRequestLinks.issueId, visible),
          )})`
        : undefined,
    );
  return {
    repositories,
    activeProjectJoin: and(
      eq(projects.id, projectRepositories.projectId),
      eq(projects.organisationId, projectRepositories.organisationId),
      isNull(projects.archivedAt),
    ),
    checkpoint: (org: string, repository: string) =>
      and(
        eq(githubPollCheckpoints.organisationId, org),
        eq(githubPollCheckpoints.repository, repository),
      ),
    repositoryCount: (org: string, visible?: SQL) =>
      sql`select cast(count(distinct ${projectRepositories.repository}) as integer) as total
        from ${projectRepositories} where ${visibleRepositories(org, visible)}`,
    pullRequestCount: (org: string, visible?: SQL) =>
      sql`select cast(count(*) as integer) as total
        from ${pullRequests} where ${visiblePullRequests(org, visible)}`,
  };
}
