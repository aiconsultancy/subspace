import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import {
  githubDeploymentStatuses,
  issueAliases,
  issues,
  organisations,
  projectRepositories,
  projects,
  pullRequestLinks,
  pullRequests,
  states,
} from "../../schema";
import { issueActivityInput } from "../issue-activity/activity";
import { appendPostgresIssueActivity } from "../issue-activity/postgres";
import { postgresTrackerRefreshStore } from "../tracker-refresh/postgres";
import type { GithubDeploymentStore, GithubEventStore } from "./contract";

type Db = (typeof Database)["Service"];

/** The PostgreSQL statements of a GitHub observation, on the caller's transaction or connection. */
export function postgresGithubEventStore(db: Db, organisationId: string): GithubEventStore {
  const actor = { organisationId, id: null };
  const trackers = postgresTrackerRefreshStore(db, actor);
  return {
    mappedProjects: (repository) =>
      db
        .select()
        .from(projectRepositories)
        .where(
          and(
            eq(projectRepositories.repository, repository),
            eq(projectRepositories.organisationId, organisationId),
          ),
        )
        .orderBy(projectRepositories.projectId),
    storedPull: (repository, number) =>
      db
        .select()
        .from(pullRequests)
        .where(
          and(
            eq(pullRequests.organisationId, organisationId),
            eq(pullRequests.repository, repository),
            eq(pullRequests.number, number),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    upsertPull: (repository, number, fields) =>
      db
        .insert(pullRequests)
        .values({ organisationId, repository, number, ...fields })
        .onConflictDoUpdate({
          target: [pullRequests.organisationId, pullRequests.repository, pullRequests.number],
          set: fields,
        })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    pullLinks: (pullRequestId) =>
      db
        .select()
        .from(pullRequestLinks)
        .where(
          and(
            eq(pullRequestLinks.organisationId, organisationId),
            eq(pullRequestLinks.pullRequestId, pullRequestId),
          ),
        ),
    unlinkableIssues: (projectIds, issueIds) =>
      db
        .select({ id: issues.id })
        .from(issues)
        .innerJoin(organisations, eq(organisations.id, issues.organisationId))
        .where(
          and(
            eq(issues.organisationId, organisationId),
            inArray(issues.id, [...issueIds]),
            or(
              ne(organisations.initiativeAccessMode, "scoped"),
              inArray(issues.projectId, [...projectIds]),
            ),
          ),
        ),
    targets: (projectIds, identifiers) =>
      Effect.gen(function* () {
        if (!projectIds.length || !identifiers.length) return [];
        const projects = [...projectIds];
        const ids = [...identifiers];
        const direct = yield* db
          .select({ issue: issues, alias: sql<string | null>`null` })
          .from(issues)
          .where(
            and(
              eq(issues.organisationId, organisationId),
              inArray(issues.identifier, ids),
              inArray(issues.projectId, projects),
            ),
          );
        const aliased = yield* db
          .select({ issue: issues, alias: issueAliases.identifier })
          .from(issueAliases)
          .innerJoin(
            issues,
            and(eq(issues.organisationId, organisationId), eq(issues.id, issueAliases.issueId)),
          )
          .where(
            and(
              eq(issueAliases.organisationId, organisationId),
              inArray(issueAliases.identifier, ids),
              inArray(issues.projectId, projects),
            ),
          );
        return [...direct, ...aliased];
      }),
    project: (projectId) =>
      db
        .select({ archivedAt: projects.archivedAt })
        .from(projects)
        .where(and(eq(projects.organisationId, organisationId), eq(projects.id, projectId)))
        .pipe(Effect.map(([row]) => row)),
    stateType: (stateId) =>
      db
        .select({ type: states.type })
        .from(states)
        .where(and(eq(states.organisationId, organisationId), eq(states.id, stateId)))
        .pipe(Effect.map(([row]) => row?.type)),
    firstCompletedState: (projectId) => trackers.stateOfType(projectId, "completed"),
    completeIssue: (issueId, change) =>
      db
        .update(issues)
        .set({ ...change, updatedAt: sql`now()`, lastActivityAt: sql`now()` })
        .where(and(eq(issues.organisationId, organisationId), eq(issues.id, issueId)))
        .pipe(Effect.asVoid),
    upsertLink: (issueId, pullRequestId, facts) =>
      db
        .insert(pullRequestLinks)
        .values({ organisationId, issueId, pullRequestId, ...facts })
        .onConflictDoUpdate({
          target: [
            pullRequestLinks.organisationId,
            pullRequestLinks.issueId,
            pullRequestLinks.pullRequestId,
          ],
          set: facts,
        })
        .pipe(Effect.asVoid),
    deactivateLink: (issueId, pullRequestId) =>
      db
        .update(pullRequestLinks)
        .set({ active: false })
        .where(
          and(
            eq(pullRequestLinks.organisationId, organisationId),
            eq(pullRequestLinks.issueId, issueId),
            eq(pullRequestLinks.pullRequestId, pullRequestId),
          ),
        )
        .pipe(Effect.asVoid),
    recordActivity: (issueId, kind, data) =>
      appendPostgresIssueActivity(db, issueActivityInput(actor, issueId, kind, data)).pipe(
        Effect.asVoid,
      ),
    trackers,
  };
}

export function postgresDeploymentStore(db: Db): GithubDeploymentStore {
  return {
    hasMapping: (statement) =>
      db
        .execute<{ mapped: boolean }>(statement)
        .pipe(Effect.map(({ rows: [row] }) => Boolean(row?.mapped))),
    insertDeployment: (statement) => db.execute(statement).pipe(Effect.asVoid),
    timestamp: (date) => sql`${sql.param(date, githubDeploymentStatuses.occurredAt)}`,
  };
}
