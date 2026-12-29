import { and, eq, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import {
  currentScopedActor,
  initiativeMode,
  loadInitiativePolicy,
  scopedInitiativePolicy,
} from "../../initiative-policy";
import {
  githubDeploymentStatuses,
  initiativeRepositories,
  issues,
  projectRepositories,
  projects,
  pullRequestLinks,
  pullRequests,
  users,
} from "../../schema";
import { lockInitiativeWrites } from "../../organisation-lock";
import { lookupReadableIssuePostgres } from "../initiative-access/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import { projectVersionCas } from "../project-version-cas/query";
import { pullReview } from "../pull-reviews";
import type { GithubEdits, GithubReadReads, GithubReadStore } from "./contract";
import { githubProjectQueries } from "./query";
import { repositoryEdits } from "./repository-edits";

const versionCas = projectVersionCas(projects, sql`now()`);

const query = githubProjectQueries(
  {
    projectRepositories,
    projects,
    issues,
    pullRequestLinks,
    pullRequests,
    githubDeploymentStatuses,
  },
  sql`date_trunc('milliseconds', ${githubDeploymentStatuses.occurredAt})`,
  sql.raw('collate "C"'),
);

export function readsPostgres(db: EffectPgDatabase): GithubReadReads {
  return {
    scope: (member) => scopedInitiativePolicy(db, member),
    project: (organisationId, reference) => lookupProjectPostgres(db, organisationId, reference),
    issue: (member, policy, reference) =>
      lookupReadableIssuePostgres(db, member, policy, reference),
    pullRequests: (organisationId, issue, includeInactive, scoped) =>
      db
        .select({ pr: pullRequests, link: pullRequestLinks })
        .from(pullRequestLinks)
        .innerJoin(pullRequests, query.pullJoin(organisationId))
        .where(query.pulls(organisationId, issue, includeInactive, scoped)),
    pullsByReference: (organisationId, policy, references) =>
      db
        .select({ pr: pullRequests, review: pullReview })
        .from(pullRequests)
        .where(query.pullsByReference(organisationId, policy, references)),
    deploymentStatuses: (organisationId, projectId, page) => {
      const base = db
        .select({ status: githubDeploymentStatuses })
        .from(githubDeploymentStatuses)
        .innerJoin(projectRepositories, query.deploymentJoin(organisationId, projectId))
        .where(query.deploymentWhere(organisationId, page?.after))
        .orderBy(...query.deploymentOrder);
      return (page?.limit === undefined ? base : base.limit(page.limit)).pipe(
        Effect.map((rows) => rows.map(({ status }) => status)),
      );
    },
    repositories: (organisationId, projectId) =>
      db
        .select({
          repository: projectRepositories.repository,
          fleetCheckoutEnabled:
            sql`coalesce(${initiativeRepositories.fleetCheckoutEnabled}, ${projectRepositories.fleetCheckoutEnabled})`.mapWith(
              projectRepositories.fleetCheckoutEnabled,
            ),
        })
        .from(projectRepositories)
        .innerJoin(
          projects,
          and(
            eq(projects.organisationId, projectRepositories.organisationId),
            eq(projects.id, projectRepositories.projectId),
          ),
        )
        .leftJoin(
          initiativeRepositories,
          and(
            eq(initiativeRepositories.organisationId, projectRepositories.organisationId),
            eq(initiativeRepositories.initiativeId, projects.initiativeId),
            eq(initiativeRepositories.repository, projectRepositories.repository),
          ),
        )
        .where(
          and(
            eq(projectRepositories.organisationId, organisationId),
            eq(projectRepositories.projectId, projectId),
          ),
        )
        .orderBy(projectRepositories.repository),
    repositoryProjects: (organisationId, repository, includeArchived, policy) =>
      db
        .select({ project: projects, lead: users })
        .from(projectRepositories)
        .innerJoin(projects, query.projectJoin(organisationId))
        .innerJoin(
          users,
          and(eq(users.organisationId, organisationId), eq(users.id, projects.leadId)),
        )
        .where(query.projectsForRepository(organisationId, repository, includeArchived, policy)),
    repositoryProjectReferences: (organisationId, repositories) =>
      db
        .select({
          repository: projectRepositories.repository,
          id: projects.id,
          key: projects.key,
        })
        .from(projectRepositories)
        .innerJoin(projects, query.projectJoin(organisationId))
        .where(query.referencesForRepositories(organisationId, repositories)),
  };
}

function editsPostgres(tx: EffectPgDatabase): GithubEdits {
  return {
    ...readsPostgres(tx),
    ...repositoryEdits(projectRepositories, (statement) =>
      tx.execute(statement).pipe(Effect.asVoid),
    ),
    lockIssues: (organisationId) => lockInitiativeWrites(tx, organisationId).pipe(Effect.asVoid),
    mode: (member) => initiativeMode(tx, member),
    currentScopedActor: (member) => currentScopedActor(tx, member),
    loadScoped: (actor) => loadInitiativePolicy(tx, actor, undefined, "scoped"),
    bumpProject: (organisationId, projectId, version) =>
      tx
        .execute<{ version: number }>(
          versionCas(organisationId, projectId, version, version + 1),
          "objects",
        )
        .pipe(Effect.map(([row]) => row?.version)),
  };
}

export function githubReadSettingsPostgres(db: EffectPgDatabase): GithubReadStore {
  return {
    reads: (work) => work(readsPostgres(db)),
    transaction: (work) => db.transaction((tx) => work(editsPostgres(tx))),
  };
}
