import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import {
  readableIssueIdsSqlite,
  readableProjectIdsSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import type { GithubPollStore } from "./contract";
import { mappedRepositoriesQuery } from "../mapped-repositories";
import { pollQueries } from "./query";

const queries = pollQueries(sqlite);

/**
 * The SQLite poll statements. Each runs on its own, so the GitHub requests in the poll never
 * happen inside a write transaction. The checkpoint only moves forward: the upsert keeps the later
 * of the stored and the proposed time.
 */
export function sqliteGithubPollStore(db: SqliteDatabase): GithubPollStore {
  return {
    scope: (member) => sqliteInitiativeAuthorisation(db).scoped(member),
    mappedRepositories: (organisationId) =>
      db
        .all<{ repository: string }>(mappedRepositoriesQuery(sqlite, organisationId))
        .pipe(Effect.map((rows) => rows.map(({ repository }) => repository))),
    checkpoint: (organisationId, repository) =>
      db
        .select({ observedThrough: sqlite.githubPollCheckpoints.observedThrough })
        .from(sqlite.githubPollCheckpoints)
        .where(queries.checkpoint(organisationId, repository))
        .pipe(Effect.map(([previous]) => previous?.observedThrough ?? null)),
    recordCoverage: (org, repository, available) =>
      db.run(queries.recordCoverage(org, repository, available)).pipe(Effect.asVoid),
    advanceCheckpoint: (organisationId, repository, observedThrough) =>
      db
        .run(queries.advanceCheckpoint(organisationId, repository, observedThrough))
        .pipe(Effect.asVoid),
    repositoryCount: (organisationId, policy) =>
      db
        .all<{ total: number }>(
          queries.repositoryCount(
            organisationId,
            policy ? readableProjectIdsSqlite({ organisationId }, policy) : undefined,
          ),
        )
        .pipe(Effect.map(([repository]) => repository?.total ?? 0)),
    pullRequestCount: (organisationId, policy) =>
      db
        .all<{ total: number }>(
          queries.pullRequestCount(
            organisationId,
            policy ? readableIssueIdsSqlite({ organisationId }, policy) : undefined,
          ),
        )
        .pipe(Effect.map(([pulls]) => pulls?.total ?? 0)),
  };
}
