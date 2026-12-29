import { and, asc, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type SqliteDatabase, sqliteReadSnapshot } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import {
  lookupReadableIssueSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import { decodeSqliteProject, lookupProjectSqlite } from "../project-lookup/sqlite";
import { projectVersionCas } from "../project-version-cas/query";
import { pullReview } from "../pull-reviews";
import type { GithubEdits, GithubReadReads, GithubReadStore } from "./contract";
import { githubProjectQueries } from "./query";
import { repositoryEdits } from "./repository-edits";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

const versionCas = projectVersionCas(sqlite.projects, sqlite.epochMilliseconds);

const query = githubProjectQueries(sqlite);

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

export function readsSqlite(tx: SqliteTransaction): GithubReadReads {
  return {
    scope: (member) => sqliteInitiativeAuthorisation(tx).scoped(member),
    project: (organisationId, reference) =>
      lookupProjectSqlite(tx, canonical(organisationId), reference),
    issue: (member, policy, reference) => lookupReadableIssueSqlite(tx, member, policy, reference),
    pullRequests: (organisationId, issue, includeInactive, scoped) =>
      tx
        .select({ pr: sqlite.pullRequests, link: sqlite.pullRequestLinks })
        .from(sqlite.pullRequestLinks)
        .innerJoin(sqlite.pullRequests, query.pullJoin(organisationId))
        .where(query.pulls(organisationId, issue, includeInactive, scoped)),
    pullsByReference: (organisationId, policy, references) =>
      tx
        .select({ pr: sqlite.pullRequests, review: pullReview })
        .from(sqlite.pullRequests)
        .where(query.pullsByReference(canonical(organisationId), policy, references)),
    deploymentStatuses: (organisationId, projectId, page) => {
      const organisation = canonical(organisationId);
      const base = tx
        .select({ status: sqlite.githubDeploymentStatuses })
        .from(sqlite.githubDeploymentStatuses)
        .innerJoin(sqlite.projectRepositories, query.deploymentJoin(organisation, projectId))
        .where(query.deploymentWhere(organisation, page?.after))
        .orderBy(...query.deploymentOrder);
      return (page?.limit === undefined ? base : base.limit(page.limit)).pipe(
        Effect.map((rows) => rows.map(({ status }) => status)),
      );
    },
    repositories: (organisationId, projectId) =>
      tx
        .select({
          repository: sqlite.projectRepositories.repository,
          fleetCheckoutEnabled:
            sql`coalesce(${sqlite.initiativeRepositories.fleetCheckoutEnabled}, ${sqlite.projectRepositories.fleetCheckoutEnabled})`.mapWith(
              sqlite.projectRepositories.fleetCheckoutEnabled,
            ),
        })
        .from(sqlite.projectRepositories)
        .innerJoin(
          sqlite.projects,
          and(
            eq(sqlite.projects.organisationId, sqlite.projectRepositories.organisationId),
            eq(sqlite.projects.id, sqlite.projectRepositories.projectId),
          ),
        )
        .leftJoin(
          sqlite.initiativeRepositories,
          and(
            eq(
              sqlite.initiativeRepositories.organisationId,
              sqlite.projectRepositories.organisationId,
            ),
            eq(sqlite.initiativeRepositories.initiativeId, sqlite.projects.initiativeId),
            eq(sqlite.initiativeRepositories.repository, sqlite.projectRepositories.repository),
          ),
        )
        .where(
          and(
            eq(sqlite.projectRepositories.organisationId, canonical(organisationId)),
            eq(sqlite.projectRepositories.projectId, canonical(projectId)),
          ),
        )
        .orderBy(asc(sqlite.projectRepositories.repository)),
    repositoryProjects: (organisationId, repository, includeArchived, policy) => {
      const organisation = canonical(organisationId);
      return tx
        .select({ project: sqlite.projects, lead: sqlite.users })
        .from(sqlite.projectRepositories)
        .innerJoin(sqlite.projects, query.projectJoin(organisation))
        .innerJoin(
          sqlite.users,
          and(
            eq(sqlite.users.organisationId, organisation),
            eq(sqlite.users.id, sqlite.projects.leadId),
          ),
        )
        .where(query.projectsForRepository(organisation, repository, includeArchived, policy))
        .pipe(
          Effect.flatMap((rows) =>
            Effect.forEach(rows, ({ project, lead }) =>
              decodeSqliteProject(project).pipe(
                Effect.map((decoded) => ({ project: decoded, lead })),
              ),
            ),
          ),
        );
    },
    repositoryProjectReferences: (organisationId, repositories) => {
      const organisation = canonical(organisationId);
      return tx
        .select({
          repository: sqlite.projectRepositories.repository,
          id: sqlite.projects.id,
          key: sqlite.projects.key,
        })
        .from(sqlite.projectRepositories)
        .innerJoin(sqlite.projects, query.projectJoin(organisation))
        .where(query.referencesForRepositories(organisation, repositories));
    },
  };
}

function editsSqlite(tx: SqliteTransaction): GithubEdits {
  const authorisation = sqliteInitiativeAuthorisation(tx);
  const repositories = repositoryEdits(sqlite.projectRepositories, (statement) =>
    tx.run(statement).pipe(Effect.asVoid),
  );
  return {
    ...readsSqlite(tx),
    // BEGIN IMMEDIATE already holds the organisation's write lock for the whole transaction.
    lockIssues: () => Effect.void,
    mode: (member) => authorisation.mode(member),
    currentScopedActor: (member) => authorisation.currentScopedActor(member),
    loadScoped: (actor) => authorisation.load(actor, undefined, "scoped"),
    bumpProject: (organisationId, projectId, version) =>
      tx
        .all<{ version: number }>(versionCas(organisationId, projectId, version, version + 1))
        .pipe(Effect.map(([row]) => row?.version)),
    removeRepositoriesExcept: (org, project, names) =>
      repositories.removeRepositoriesExcept(canonical(org), canonical(project), names),
    addRepositories: (org, project, names) =>
      repositories.addRepositories(canonical(org), canonical(project), names),
    setCheckoutEnabled: (org, project, names, enabled) =>
      repositories.setCheckoutEnabled(canonical(org), canonical(project), names, enabled),
  };
}

export function githubReadSettingsSqlite(db: SqliteDatabase): GithubReadStore {
  return {
    reads: (work) => sqliteReadSnapshot(db.transaction((tx) => work(readsSqlite(tx)))),
    transaction: (work) => db.transaction((tx) => work(editsSqlite(tx))),
  };
}
