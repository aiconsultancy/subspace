import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

type Tables = Pick<
  typeof postgres | typeof sqlite,
  "projectRepositories" | "githubPollCheckpoints" | "pullRequests" | "pullRequestLinks"
>;

/** Polling checkpoints and status scopes; status includes archived-project mappings. */
export function pollQueries({
  projectRepositories,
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
    checkpoint: (org: string, repository: string) =>
      and(
        eq(githubPollCheckpoints.organisationId, org),
        eq(githubPollCheckpoints.repository, repository),
      ),
    recordCoverage: (org: string, repository: string, available: "ok" | "denied" | "offline") =>
      available === "ok"
        ? sql`delete from github_poll_failures where organisation_id=${org} and repository=${repository}`
        : sql`insert into github_poll_failures(organisation_id,repository,failure) values(${org},${repository},${available}) on conflict(organisation_id,repository) do update set failure=excluded.failure where excluded.failure='denied'`,
    advanceCheckpoint: (org: string, repository: string, observedThrough: Date) =>
      // NOT NULL rejects a null proposal before conflict handling; even unchanged times update.
      sql`insert into ${githubPollCheckpoints} (
          ${sql.identifier(githubPollCheckpoints.organisationId.name)},
          ${sql.identifier(githubPollCheckpoints.repository.name)},
          ${sql.identifier(githubPollCheckpoints.observedThrough.name)}
        ) values (
          ${sql.param(org, githubPollCheckpoints.organisationId)},
          ${sql.param(repository, githubPollCheckpoints.repository)},
          ${sql.param(observedThrough, githubPollCheckpoints.observedThrough)}
        )
        on conflict (
          ${sql.identifier(githubPollCheckpoints.organisationId.name)},
          ${sql.identifier(githubPollCheckpoints.repository.name)}
        ) do update set ${sql.identifier(githubPollCheckpoints.observedThrough.name)} =
          case when excluded.observed_through > ${githubPollCheckpoints.observedThrough}
            then excluded.observed_through
            else ${githubPollCheckpoints.observedThrough}
          end`,
    repositoryCount: (org: string, visible?: SQL) =>
      sql`select cast(count(distinct ${projectRepositories.repository}) as integer) as total
        from ${projectRepositories} where ${visibleRepositories(org, visible)}`,
    pullRequestCount: (org: string, visible?: SQL) =>
      sql`select cast(count(*) as integer) as total
        from ${pullRequests} where ${visiblePullRequests(org, visible)}`,
  };
}
