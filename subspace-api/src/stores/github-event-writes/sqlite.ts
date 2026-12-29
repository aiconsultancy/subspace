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
import type { GithubDeploymentStore, GithubEventStore } from "./contract";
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
  const trackers = sqliteTrackerRefreshStore(tx, actor, append);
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
      Effect.gen(function* () {
        if (!projectIds.length || !identifiers.length) return [];
        const projectJson = JSON.stringify(projectIds);
        const ids = [...identifiers];
        const direct = yield* tx
          .select({ issue: sqlite.issues, alias: sql<string | null>`null` })
          .from(sqlite.issues)
          .where(
            and(
              eq(sqlite.issues.organisationId, org),
              inArray(sqlite.issues.identifier, ids),
              // Repository mappings have no limit. Bind the project IDs as one JSON value.
              sql`${sqlite.issues.projectId} in (select value from json_each(${projectJson}))`,
            ),
          );
        const aliased = yield* tx
          .select({ issue: sqlite.issues, alias: sqlite.issueAliases.identifier })
          .from(sqlite.issueAliases)
          .innerJoin(
            sqlite.issues,
            and(
              eq(sqlite.issues.organisationId, org),
              eq(sqlite.issues.id, sqlite.issueAliases.issueId),
            ),
          )
          .where(
            and(
              eq(sqlite.issueAliases.organisationId, org),
              inArray(sqlite.issueAliases.identifier, ids),
              sql`${sqlite.issues.projectId} in (select value from json_each(${projectJson}))`,
            ),
          );
        return [...direct, ...aliased];
      }),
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
    firstCompletedState: (projectId) => trackers.stateOfType(canonical(projectId), "completed"),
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
    recordActivity: (issueId, kind, data) =>
      append(issueActivityInput(actor, issueId, kind, data)).pipe(Effect.asVoid),
    trackers,
  };
}

/** The deployment statements, which need no transaction: each is a single read or insert. */
function sqliteDeploymentStore(db: SqliteDatabase): GithubDeploymentStore {
  return {
    hasMapping: (statement) =>
      db.all<{ mapped: number }>(statement).pipe(Effect.map(([row]) => Boolean(row?.mapped))),
    insertDeployment: (statement) => db.run(statement).pipe(Effect.asVoid),
    timestamp: (date) => sql`${sql.param(date, sqlite.githubDeploymentStatuses.occurredAt)}`,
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
  return (organisationId, { repository, pull, polledAt }) => {
    const org = canonical(organisationId);
    return activity.withIssueActivity((tx, append) =>
      observePullWith(
        sqliteGithubEventStore(tx, org, append),
        repository.toLowerCase(),
        pull,
        () => extractLinks(pull),
        polledAt,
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
    sqliteDeploymentStore(db),
    canonical(organisationId),
    event.repository.full_name.toLowerCase(),
    event,
  );
}
