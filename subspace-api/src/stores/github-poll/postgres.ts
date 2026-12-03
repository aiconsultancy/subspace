import { sql } from "drizzle-orm";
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
import { pollQueries } from "./query";

type Db = (typeof Database)["Service"];
const queries = pollQueries({
  projectRepositories,
  projects,
  githubPollCheckpoints,
  pullRequests,
  pullRequestLinks,
});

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
        .innerJoin(projects, queries.activeProjectJoin)
        .where(queries.repositories(organisationId))
        .pipe(Effect.map((rows) => rows.map(({ repository }) => repository))),
    checkpoint: (organisationId, repository) =>
      db
        .select({ observedThrough: githubPollCheckpoints.observedThrough })
        .from(githubPollCheckpoints)
        .where(queries.checkpoint(organisationId, repository))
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
          queries.visibleRepositories(
            organisationId,
            policy ? readableProjectIds({ organisationId }, policy) : undefined,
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
          queries.visiblePullRequests(
            organisationId,
            policy ? readableIssueIds({ organisationId }, policy) : undefined,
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
