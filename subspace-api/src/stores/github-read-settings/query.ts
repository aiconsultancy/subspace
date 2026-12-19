import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { InitiativePolicy } from "../initiative-access/policy";
import { visibleProjectFilter } from "../initiative-access/query";
import type { DeploymentStatusCursor } from "./contract";

type RepositoryTables = Pick<
  typeof postgres | typeof sqlite,
  | "projectRepositories"
  | "projects"
  | "pullRequestLinks"
  | "pullRequests"
  | "githubDeploymentStatuses"
>;

export function repositoryMapping(
  table: RepositoryTables["projectRepositories"],
  organisationId: string,
  projectId: string | SQLWrapper,
  repository: string | SQLWrapper,
) {
  return and(
    eq(table.organisationId, organisationId),
    eq(table.projectId, projectId),
    eq(table.repository, repository),
  );
}

export function githubProjectQueries(
  {
    projectRepositories,
    projects,
    pullRequestLinks,
    pullRequests,
    githubDeploymentStatuses,
  }: RepositoryTables,
  deploymentMilliseconds = sql`${githubDeploymentStatuses.occurredAt}`,
  compositeCollation: SQL = sql.raw("collate binary"),
) {
  // Preserve bytewise ordering of the legacy composite suffix "<repository>:<deploymentId>:<statusId>".
  const compositeSuffix = sql`(${githubDeploymentStatuses.repository} || ':' || cast(${githubDeploymentStatuses.deploymentId} as text) || ':' || cast(${githubDeploymentStatuses.statusId} as text)) ${compositeCollation}`;
  return {
    pullJoin: (org: string) =>
      and(
        eq(pullRequests.organisationId, org),
        eq(pullRequests.id, pullRequestLinks.pullRequestId),
      ),
    pulls: (
      org: string,
      issue: { id: string; projectId: string },
      includeInactive: boolean,
      scoped: boolean,
    ) =>
      and(
        eq(pullRequestLinks.organisationId, org),
        eq(pullRequestLinks.issueId, issue.id),
        scoped
          ? sql`exists (select 1 from ${projectRepositories} where ${repositoryMapping(projectRepositories, org, issue.projectId, pullRequests.repository)})`
          : undefined,
        includeInactive ? undefined : eq(pullRequestLinks.active, true),
      ),
    deploymentJoin: (org: string, projectId: string) =>
      repositoryMapping(projectRepositories, org, projectId, githubDeploymentStatuses.repository),
    deploymentOrder: [desc(deploymentMilliseconds), asc(compositeSuffix)] as const,
    deploymentWhere: (org: string, after?: DeploymentStatusCursor) => {
      const afterTime = after
        ? sql.param(after.occurredAt, githubDeploymentStatuses.occurredAt)
        : undefined;
      const afterSuffix = after
        ? `${after.repository}:${after.deploymentId}:${after.statusId}`
        : undefined;
      return and(
        eq(githubDeploymentStatuses.organisationId, org),
        after && afterTime && afterSuffix
          ? or(
              lt(deploymentMilliseconds, afterTime),
              and(eq(deploymentMilliseconds, afterTime), gt(compositeSuffix, afterSuffix)),
            )
          : undefined,
      );
    },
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
        visibleProjectFilter(policy, projects.id, projects.initiativeId),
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
