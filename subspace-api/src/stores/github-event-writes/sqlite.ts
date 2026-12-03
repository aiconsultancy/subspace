import { and, asc, eq, inArray, ne, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { extractLinks, type recordDeployment } from "../../github";
import type { GithubPullRecorder } from "../github-poll/contract";
import { issueActivityInput } from "../issue-activity/activity";
import {
  type SqliteIssueTransaction,
  type AppendSqliteIssueActivity,
  type SqliteIssueActivity,
} from "../issue-activity/sqlite";
import { sqliteTrackerRefreshStore } from "../tracker-refresh/sqlite";
import type { GithubEventStore } from "./contract";
import { observePullWith, recordDeploymentWith } from "./policy";

type DeploymentEvent = Parameters<typeof recordDeployment>[1];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/**
 * The SQLite GitHub statements for one organisation, inside the caller's write transaction. SQLite's
 * BEGIN IMMEDIATE already holds the write lock that PostgreSQL takes with `lockIssues`. Activity goes
 * through `append`, which records the audit, inbox and live rows in that transaction.
 */
export function sqliteGithubEventStore(
  tx: SqliteIssueTransaction,
  organisationId: string,
  append: AppendSqliteIssueActivity,
): GithubEventStore {
  const org = canonical(organisationId);
  const actor = { organisationId: org, id: null };
  return {
    mappedProjects: (repository) =>
      tx
        .select()
        .from(sqlite.projectRepositories)
        .where(
          and(
            eq(sqlite.projectRepositories.repository, repository),
            eq(sqlite.projectRepositories.organisationId, org),
          ),
        )
        .orderBy(asc(sqlite.projectRepositories.projectId)),
    storedPull: (repository, number) =>
      tx
        .select()
        .from(sqlite.pullRequests)
        .where(
          and(
            eq(sqlite.pullRequests.organisationId, org),
            eq(sqlite.pullRequests.repository, repository),
            eq(sqlite.pullRequests.number, number),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    upsertPull: (repository, number, fields) =>
      tx
        .insert(sqlite.pullRequests)
        .values({ organisationId: org, repository, number, ...fields })
        .onConflictDoUpdate({
          target: [
            sqlite.pullRequests.organisationId,
            sqlite.pullRequests.repository,
            sqlite.pullRequests.number,
          ],
          set: fields,
        })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    pullLinks: (pullRequestId) =>
      tx
        .select()
        .from(sqlite.pullRequestLinks)
        .where(
          and(
            eq(sqlite.pullRequestLinks.organisationId, org),
            eq(sqlite.pullRequestLinks.pullRequestId, canonical(pullRequestId)),
          ),
        ),
    unlinkableIssues: (projectIds, issueIds) =>
      tx
        .select({ id: sqlite.issues.id })
        .from(sqlite.issues)
        .innerJoin(sqlite.organisations, eq(sqlite.organisations.id, sqlite.issues.organisationId))
        .where(
          and(
            eq(sqlite.issues.organisationId, org),
            sql`${sqlite.issues.id} in (select value from json_each(${JSON.stringify(issueIds)}))`,
            or(
              ne(sqlite.organisations.initiativeAccessMode, "scoped"),
              sql`${sqlite.issues.projectId} in (select value from json_each(${JSON.stringify(projectIds)}))`,
            ),
          ),
        ),
    targets: (projectIds, identifiers) =>
      tx
        .select({ issue: sqlite.issues, alias: sqlite.issueAliases.identifier })
        .from(sqlite.issues)
        .leftJoin(
          sqlite.issueAliases,
          and(
            eq(sqlite.issueAliases.organisationId, org),
            eq(sqlite.issueAliases.issueId, sqlite.issues.id),
            inArray(sqlite.issueAliases.identifier, [...identifiers]),
          ),
        )
        .where(
          and(
            eq(sqlite.issues.organisationId, org),
            // Repository mappings have no limit. Bind the project IDs as one JSON value.
            sql`${sqlite.issues.projectId} in (select value from json_each(${JSON.stringify(projectIds)}))`,
            or(
              inArray(sqlite.issues.identifier, [...identifiers]),
              inArray(sqlite.issueAliases.identifier, [...identifiers]),
            ),
          ),
        ),
    project: (projectId) =>
      tx
        .select({ archivedAt: sqlite.projects.archivedAt })
        .from(sqlite.projects)
        .where(
          and(
            eq(sqlite.projects.organisationId, org),
            eq(sqlite.projects.id, canonical(projectId)),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    stateType: (stateId) =>
      tx
        .select({ type: sqlite.states.type })
        .from(sqlite.states)
        .where(and(eq(sqlite.states.organisationId, org), eq(sqlite.states.id, canonical(stateId))))
        .pipe(Effect.map(([row]) => row?.type)),
    firstCompletedState: (projectId) =>
      tx
        .select({ id: sqlite.states.id })
        .from(sqlite.states)
        .where(
          and(
            eq(sqlite.states.organisationId, org),
            eq(sqlite.states.projectId, canonical(projectId)),
            eq(sqlite.states.type, "completed"),
          ),
        )
        .orderBy(asc(sqlite.states.position), asc(sqlite.states.id))
        .limit(1)
        .pipe(Effect.map(([row]) => row)),
    completeIssue: (issueId, change) =>
      tx
        .update(sqlite.issues)
        .set({
          ...change,
          stateId: canonical(change.stateId),
          updatedAt: sqlite.epochMilliseconds,
          lastActivityAt: sqlite.epochMilliseconds,
        })
        .where(and(eq(sqlite.issues.organisationId, org), eq(sqlite.issues.id, canonical(issueId))))
        .pipe(Effect.asVoid),
    upsertLink: (issueId, pullRequestId, facts) =>
      tx
        .insert(sqlite.pullRequestLinks)
        .values({
          organisationId: org,
          issueId: canonical(issueId),
          pullRequestId: canonical(pullRequestId),
          ...facts,
        })
        .onConflictDoUpdate({
          target: [
            sqlite.pullRequestLinks.organisationId,
            sqlite.pullRequestLinks.issueId,
            sqlite.pullRequestLinks.pullRequestId,
          ],
          set: facts,
        })
        .pipe(Effect.asVoid),
    deactivateLink: (issueId, pullRequestId) =>
      tx
        .update(sqlite.pullRequestLinks)
        .set({ active: false })
        .where(
          and(
            eq(sqlite.pullRequestLinks.organisationId, org),
            eq(sqlite.pullRequestLinks.issueId, canonical(issueId)),
            eq(sqlite.pullRequestLinks.pullRequestId, canonical(pullRequestId)),
          ),
        )
        .pipe(Effect.asVoid),
    insertDeployment: (row) =>
      tx
        .insert(sqlite.githubDeploymentStatuses)
        .values({ organisationId: org, ...row })
        .onConflictDoNothing()
        .pipe(Effect.asVoid),
    recordActivity: (issueId, kind, data) =>
      append(issueActivityInput(actor, issueId, kind, data)).pipe(Effect.asVoid),
    trackers: sqliteTrackerRefreshStore(tx, actor, append),
  };
}

/** The deployment statements, which need no transaction: each is a single read or insert. */
function sqliteDeploymentStore(db: SqliteDatabase, organisationId: string) {
  const org = canonical(organisationId);
  return {
    mappedProjects: (repository: string) =>
      db
        .select()
        .from(sqlite.projectRepositories)
        .where(
          and(
            eq(sqlite.projectRepositories.repository, repository),
            eq(sqlite.projectRepositories.organisationId, org),
          ),
        )
        .orderBy(asc(sqlite.projectRepositories.projectId)),
    insertDeployment: (row: Parameters<GithubEventStore["insertDeployment"]>[0]) =>
      db
        .insert(sqlite.githubDeploymentStatuses)
        .values({ organisationId: org, ...row })
        .onConflictDoNothing()
        .pipe(Effect.asVoid),
  };
}

/**
 * Records one polled pull request in its own SQLite write transaction, with the same observation
 * rules as the PostgreSQL recorder. Its changes and the issue activity they produce commit together;
 * a failure rolls all of them back and publishes nothing.
 */
export function sqlitePullRecorder(
  activity: SqliteIssueActivity,
): GithubPullRecorder<unknown, never> {
  return (organisationId, { repository, pull }) => {
    const org = canonical(organisationId);
    return activity.withIssueActivity((tx, append) =>
      observePullWith(sqliteGithubEventStore(tx, org, append), repository.toLowerCase(), pull, () =>
        extractLinks(pull),
      ),
    );
  };
}

/** Records one deployment status in SQLite, as the PostgreSQL `recordDeployment` does. */
export function recordDeploymentSqlite(
  db: SqliteDatabase,
  event: DeploymentEvent,
  organisationId: string,
) {
  return recordDeploymentWith(
    sqliteDeploymentStore(db, organisationId),
    event.repository.full_name.toLowerCase(),
    event,
  );
}
