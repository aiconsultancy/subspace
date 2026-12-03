import { and, eq, exists, inArray, isNull, notInArray, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import {
  currentScopedActor,
  initiativeMode,
  loadInitiativePolicy,
  scopedInitiativePolicy,
  visibleProjectFilter,
} from "../../initiative-policy";
import {
  githubDeploymentStatuses,
  organisations,
  projectRepositories,
  projects,
  pullRequestLinks,
  pullRequests,
  users,
} from "../../schema";
import { lookupReadableIssuePostgres } from "../initiative-access/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import type { GithubEdits, GithubReadReads, GithubReadStore } from "./contract";

function readsPostgres(db: EffectPgDatabase): GithubReadReads {
  return {
    scope: (member) => scopedInitiativePolicy(db, member),
    project: (organisationId, reference) => lookupProjectPostgres(db, organisationId, reference),
    issue: (member, policy, reference) =>
      lookupReadableIssuePostgres(db, member, policy, reference),
    pullRequests: (organisationId, issue, includeInactive, scoped) =>
      db
        .select({ pr: pullRequests, link: pullRequestLinks })
        .from(pullRequestLinks)
        .innerJoin(
          pullRequests,
          and(
            eq(pullRequests.organisationId, organisationId),
            eq(pullRequests.id, pullRequestLinks.pullRequestId),
          ),
        )
        .where(
          and(
            eq(pullRequestLinks.organisationId, organisationId),
            eq(pullRequestLinks.issueId, issue.id),
            scoped
              ? exists(
                  db
                    .select({ id: projectRepositories.projectId })
                    .from(projectRepositories)
                    .where(
                      and(
                        eq(projectRepositories.organisationId, organisationId),
                        eq(projectRepositories.projectId, issue.projectId),
                        eq(projectRepositories.repository, pullRequests.repository),
                      ),
                    ),
                )
              : undefined,
            includeInactive ? undefined : eq(pullRequestLinks.active, true),
          ),
        ),
    deploymentStatuses: (organisationId, projectId) =>
      db
        .select({ status: githubDeploymentStatuses })
        .from(githubDeploymentStatuses)
        .innerJoin(
          projectRepositories,
          and(
            eq(projectRepositories.organisationId, organisationId),
            eq(projectRepositories.projectId, projectId),
            eq(projectRepositories.repository, githubDeploymentStatuses.repository),
          ),
        )
        .where(eq(githubDeploymentStatuses.organisationId, organisationId))
        .pipe(Effect.map((rows) => rows.map(({ status }) => status))),
    repositories: (organisationId, projectId) =>
      db
        .select()
        .from(projectRepositories)
        .where(
          and(
            eq(projectRepositories.organisationId, organisationId),
            eq(projectRepositories.projectId, projectId),
          ),
        )
        .orderBy(projectRepositories.repository)
        .pipe(Effect.map((rows) => rows.map(({ repository }) => repository))),
    repositoryProjects: (organisationId, repository, includeArchived, policy) =>
      db
        .select({ project: projects, lead: users })
        .from(projectRepositories)
        .innerJoin(
          projects,
          and(
            eq(projects.organisationId, organisationId),
            eq(projects.id, projectRepositories.projectId),
          ),
        )
        .innerJoin(
          users,
          and(eq(users.organisationId, organisationId), eq(users.id, projects.leadId)),
        )
        .where(
          and(
            eq(projectRepositories.organisationId, organisationId),
            eq(projectRepositories.repository, repository),
            visibleProjectFilter(policy, projects.initiativeId),
            includeArchived ? undefined : isNull(projects.archivedAt),
          ),
        ),
    repositoryProjectReferences: (organisationId, repositories) =>
      db
        .select({
          repository: projectRepositories.repository,
          id: projects.id,
          key: projects.key,
        })
        .from(projectRepositories)
        .innerJoin(
          projects,
          and(
            eq(projects.organisationId, organisationId),
            eq(projects.id, projectRepositories.projectId),
          ),
        )
        .where(
          and(
            eq(projectRepositories.organisationId, organisationId),
            inArray(projectRepositories.repository, [...repositories]),
            isNull(projects.archivedAt),
          ),
        ),
  };
}

function editsPostgres(tx: EffectPgDatabase): GithubEdits {
  return {
    ...readsPostgres(tx),
    lockIssues: (organisationId) =>
      tx
        .select({ id: organisations.id })
        .from(organisations)
        .where(eq(organisations.id, organisationId))
        .for("update")
        .pipe(Effect.asVoid),
    mode: (member) => initiativeMode(tx, member),
    currentScopedActor: (member) => currentScopedActor(tx, member),
    loadScoped: (actor) => loadInitiativePolicy(tx, actor, undefined, "scoped"),
    bumpProject: (organisationId, projectId, version) =>
      tx
        .update(projects)
        .set({ version: version + 1, updatedAt: sql`now()` })
        .where(
          and(
            eq(projects.organisationId, organisationId),
            eq(projects.id, projectId),
            eq(projects.version, version),
          ),
        )
        .returning()
        .pipe(Effect.map(([row]) => row?.version)),
    removeRepositoriesExcept: (organisationId, projectId, repositories) =>
      tx
        .delete(projectRepositories)
        .where(
          and(
            eq(projectRepositories.organisationId, organisationId),
            eq(projectRepositories.projectId, projectId),
            repositories.length
              ? notInArray(projectRepositories.repository, [...repositories])
              : undefined,
          ),
        )
        .pipe(Effect.asVoid),
    addRepositories: (organisationId, projectId, repositories) =>
      tx
        .insert(projectRepositories)
        .values(repositories.map((repository) => ({ organisationId, projectId, repository })))
        .onConflictDoNothing()
        .pipe(Effect.asVoid),
  };
}

export function githubReadSettingsPostgres(db: EffectPgDatabase): GithubReadStore {
  return {
    reads: (work) => work(readsPostgres(db)),
    transaction: (work) => db.transaction((tx) => work(editsPostgres(tx))),
  };
}
