import { and, asc, eq, exists, inArray, isNull, notInArray } from "drizzle-orm";
import { Effect } from "effect";
import { type SqliteDatabase, sqliteReadSnapshot } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import {
  lookupReadableIssueSqlite,
  sqliteInitiativeAuthorisation,
  visibleProjectFilterSqlite,
} from "../initiative-access/sqlite";
import { decodeSqliteProject, lookupProjectSqlite } from "../project-lookup/sqlite";
import type { GithubEdits, GithubReadReads, GithubReadStore } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

export function readsSqlite(tx: SqliteTransaction): GithubReadReads {
  return {
    scope: (member) => sqliteInitiativeAuthorisation(tx).scoped(member),
    project: (organisationId, reference) =>
      lookupProjectSqlite(tx, canonical(organisationId), reference),
    issue: (member, policy, reference) => lookupReadableIssueSqlite(tx, member, policy, reference),
    pullRequests: (organisationId, issue, includeInactive, scoped) => {
      const organisation = canonical(organisationId);
      return tx
        .select({ pr: sqlite.pullRequests, link: sqlite.pullRequestLinks })
        .from(sqlite.pullRequestLinks)
        .innerJoin(
          sqlite.pullRequests,
          and(
            eq(sqlite.pullRequests.organisationId, organisation),
            eq(sqlite.pullRequests.id, sqlite.pullRequestLinks.pullRequestId),
          ),
        )
        .where(
          and(
            eq(sqlite.pullRequestLinks.organisationId, organisation),
            eq(sqlite.pullRequestLinks.issueId, canonical(issue.id)),
            scoped
              ? exists(
                  tx
                    .select({ id: sqlite.projectRepositories.projectId })
                    .from(sqlite.projectRepositories)
                    .where(
                      and(
                        eq(sqlite.projectRepositories.organisationId, organisation),
                        eq(sqlite.projectRepositories.projectId, canonical(issue.projectId)),
                        eq(sqlite.projectRepositories.repository, sqlite.pullRequests.repository),
                      ),
                    ),
                )
              : undefined,
            includeInactive ? undefined : eq(sqlite.pullRequestLinks.active, true),
          ),
        );
    },
    deploymentStatuses: (organisationId, projectId) => {
      const organisation = canonical(organisationId);
      return tx
        .select({ status: sqlite.githubDeploymentStatuses })
        .from(sqlite.githubDeploymentStatuses)
        .innerJoin(
          sqlite.projectRepositories,
          and(
            eq(sqlite.projectRepositories.organisationId, organisation),
            eq(sqlite.projectRepositories.projectId, canonical(projectId)),
            eq(sqlite.projectRepositories.repository, sqlite.githubDeploymentStatuses.repository),
          ),
        )
        .where(eq(sqlite.githubDeploymentStatuses.organisationId, organisation))
        .pipe(Effect.map((rows) => rows.map(({ status }) => status)));
    },
    repositories: (organisationId, projectId) =>
      tx
        .select()
        .from(sqlite.projectRepositories)
        .where(
          and(
            eq(sqlite.projectRepositories.organisationId, canonical(organisationId)),
            eq(sqlite.projectRepositories.projectId, canonical(projectId)),
          ),
        )
        .orderBy(asc(sqlite.projectRepositories.repository))
        .pipe(Effect.map((rows) => rows.map(({ repository }) => repository))),
    repositoryProjects: (organisationId, repository, includeArchived, policy) => {
      const organisation = canonical(organisationId);
      return tx
        .select({ project: sqlite.projects, lead: sqlite.users })
        .from(sqlite.projectRepositories)
        .innerJoin(
          sqlite.projects,
          and(
            eq(sqlite.projects.organisationId, organisation),
            eq(sqlite.projects.id, sqlite.projectRepositories.projectId),
          ),
        )
        .innerJoin(
          sqlite.users,
          and(
            eq(sqlite.users.organisationId, organisation),
            eq(sqlite.users.id, sqlite.projects.leadId),
          ),
        )
        .where(
          and(
            eq(sqlite.projectRepositories.organisationId, organisation),
            eq(sqlite.projectRepositories.repository, repository),
            visibleProjectFilterSqlite(policy, sqlite.projects.initiativeId),
            includeArchived ? undefined : isNull(sqlite.projects.archivedAt),
          ),
        )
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
        .innerJoin(
          sqlite.projects,
          and(
            eq(sqlite.projects.organisationId, organisation),
            eq(sqlite.projects.id, sqlite.projectRepositories.projectId),
          ),
        )
        .where(
          and(
            eq(sqlite.projectRepositories.organisationId, organisation),
            inArray(sqlite.projectRepositories.repository, [...repositories]),
            isNull(sqlite.projects.archivedAt),
          ),
        );
    },
  };
}

function editsSqlite(tx: SqliteTransaction): GithubEdits {
  const authorisation = sqliteInitiativeAuthorisation(tx);
  return {
    ...readsSqlite(tx),
    // BEGIN IMMEDIATE already holds the organisation's write lock for the whole transaction.
    lockIssues: () => Effect.void,
    mode: (member) => authorisation.mode(member),
    currentScopedActor: (member) => authorisation.currentScopedActor(member),
    loadScoped: (actor) => authorisation.load(actor, undefined, "scoped"),
    bumpProject: (organisationId, projectId, version) =>
      tx
        .update(sqlite.projects)
        .set({ version: version + 1, updatedAt: sqlite.epochMilliseconds })
        .where(
          and(
            eq(sqlite.projects.organisationId, canonical(organisationId)),
            eq(sqlite.projects.id, canonical(projectId)),
            eq(sqlite.projects.version, version),
          ),
        )
        .returning()
        .pipe(Effect.map(([row]) => row?.version)),
    removeRepositoriesExcept: (organisationId, projectId, repositories) =>
      tx
        .delete(sqlite.projectRepositories)
        .where(
          and(
            eq(sqlite.projectRepositories.organisationId, canonical(organisationId)),
            eq(sqlite.projectRepositories.projectId, canonical(projectId)),
            repositories.length
              ? notInArray(sqlite.projectRepositories.repository, [...repositories])
              : undefined,
          ),
        )
        .pipe(Effect.asVoid),
    addRepositories: (organisationId, projectId, repositories) =>
      tx
        .insert(sqlite.projectRepositories)
        .values(
          repositories.map((repository) => ({
            organisationId: canonical(organisationId),
            projectId: canonical(projectId),
            repository,
          })),
        )
        .onConflictDoNothing()
        .pipe(Effect.asVoid),
  };
}

export function githubReadSettingsSqlite(db: SqliteDatabase): GithubReadStore {
  return {
    reads: (work) => sqliteReadSnapshot(db.transaction((tx) => work(readsSqlite(tx)))),
    transaction: (work) => db.transaction((tx) => work(editsSqlite(tx))),
  };
}
