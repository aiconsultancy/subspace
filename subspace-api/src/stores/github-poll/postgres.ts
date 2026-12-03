import { and, eq, exists, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import { recordPullRequest } from "../../github";
import {
  readableIssueIds,
  readableProjectIds,
  scopedInitiativePolicy,
} from "../../initiative-policy";
import {
  githubPollCheckpoints,
  projectRepositories,
  projects,
  pullRequestLinks,
  pullRequests,
} from "../../schema";
import type { GithubPollStore, GithubPull } from "./contract";

type Db = (typeof Database)["Service"];

/** The PostgreSQL poll statements, in the order the poll and its status issue them. */
export function postgresGithubPollStore(db: Db): GithubPollStore {
  return {
    scope: (member) => scopedInitiativePolicy(db, member),
    mappedRepositories: (organisationId) =>
      db
        .selectDistinct({
          repository: projectRepositories.repository,
        })
        .from(projectRepositories)
        .innerJoin(
          projects,
          and(
            eq(projects.id, projectRepositories.projectId),
            eq(projects.organisationId, projectRepositories.organisationId),
            sql`${projects.archivedAt} is null`,
          ),
        )
        .where(eq(projectRepositories.organisationId, organisationId))
        .pipe(Effect.map((rows) => rows.map(({ repository }) => repository))),
    checkpoint: (organisationId, repository) =>
      db
        .select()
        .from(githubPollCheckpoints)
        .where(
          and(
            eq(githubPollCheckpoints.organisationId, organisationId),
            eq(githubPollCheckpoints.repository, repository),
          ),
        )
        .pipe(Effect.map(([previous]) => previous?.observedThrough ?? null)),
    advanceCheckpoint: (organisationId, repository, observedThrough) =>
      db
        .insert(githubPollCheckpoints)
        .values({ organisationId, repository, observedThrough })
        .onConflictDoUpdate({
          target: [githubPollCheckpoints.organisationId, githubPollCheckpoints.repository],
          set: {
            observedThrough: sql`greatest(${githubPollCheckpoints.observedThrough}, ${observedThrough.toISOString()}::timestamptz)`,
          },
        })
        .pipe(Effect.asVoid),
    repositoryCount: (organisationId, policy) =>
      db
        .select({
          total: sql<number>`count(distinct ${projectRepositories.repository})::int`,
        })
        .from(projectRepositories)
        .where(
          and(
            eq(projectRepositories.organisationId, organisationId),
            policy
              ? inArray(
                  projectRepositories.projectId,
                  readableProjectIds(db, { organisationId }, policy),
                )
              : undefined,
          ),
        )
        .pipe(Effect.map(([repository]) => repository?.total ?? 0)),
    pullRequestCount: (organisationId, policy) =>
      db
        .select({
          total: sql<number>`count(*)::int`,
        })
        .from(pullRequests)
        .where(
          and(
            eq(pullRequests.organisationId, organisationId),
            policy
              ? exists(
                  db
                    .select({ id: pullRequestLinks.issueId })
                    .from(pullRequestLinks)
                    .where(
                      and(
                        eq(pullRequestLinks.organisationId, organisationId),
                        eq(pullRequestLinks.pullRequestId, pullRequests.id),
                        eq(pullRequestLinks.active, true),
                        inArray(
                          pullRequestLinks.issueId,
                          readableIssueIds(db, { organisationId }, policy),
                        ),
                      ),
                    ),
                )
              : undefined,
          ),
        )
        .pipe(Effect.map(([pulls]) => pulls?.total ?? 0)),
  };
}

export function postgresPullRecorder(db: Db) {
  return (organisationId: string, { repository, pull }: GithubPull) =>
    recordPullRequest(
      db,
      { repository: { full_name: repository }, pull_request: pull },
      organisationId,
    );
}
