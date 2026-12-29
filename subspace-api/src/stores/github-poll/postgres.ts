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
import { mappedRepositoriesQuery } from "../mapped-repositories";
import type { GithubPollStore, GithubPull } from "./contract";
import { pollQueries } from "./query";

type Db = (typeof Database)["Service"];
const queries = pollQueries({
  projectRepositories,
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
        .execute<{ repository: string }>(
          mappedRepositoriesQuery({ projectRepositories, projects }, organisationId),
          "objects",
        )
        .pipe(Effect.map((rows) => rows.map(({ repository }) => repository))),
    checkpoint: (organisationId, repository) =>
      db
        .select({ observedThrough: githubPollCheckpoints.observedThrough })
        .from(githubPollCheckpoints)
        .where(queries.checkpoint(organisationId, repository))
        .pipe(Effect.map(([previous]) => previous?.observedThrough ?? null)),
    recordCoverage: (org, repository, available) =>
      db.execute(queries.recordCoverage(org, repository, available)).pipe(Effect.asVoid),
    advanceCheckpoint: (organisationId, repository, observedThrough) =>
      db
        .execute(queries.advanceCheckpoint(organisationId, repository, observedThrough))
        .pipe(Effect.asVoid),
    repositoryCount: (organisationId, policy) =>
      db
        .execute<{ total: number }>(
          queries.repositoryCount(
            organisationId,
            policy ? readableProjectIds({ organisationId }, policy) : undefined,
          ),
          "objects",
        )
        .pipe(Effect.map(([repository]) => repository?.total ?? 0)),
    pullRequestCount: (organisationId, policy) =>
      db
        .execute<{ total: number }>(
          queries.pullRequestCount(
            organisationId,
            policy ? readableIssueIds({ organisationId }, policy) : undefined,
          ),
          "objects",
        )
        .pipe(Effect.map(([pulls]) => pulls?.total ?? 0)),
  };
}

export function postgresPullRecorder(db: Db) {
  return (organisationId: string, { repository, pull, polledAt }: GithubPull) =>
    recordPullRequest(
      db,
      { repository: { full_name: repository }, pull_request: pull },
      organisationId,
      polledAt,
    );
}
