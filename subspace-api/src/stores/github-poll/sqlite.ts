import { sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import {
  readableIssueIdsSqlite,
  readableProjectIdsSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import type { GithubPollStore } from "./contract";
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
        .selectDistinct({
          repository: sqlite.projectRepositories.repository,
        })
        .from(sqlite.projectRepositories)
        .innerJoin(sqlite.projects, queries.activeProjectJoin)
        .where(queries.repositories(organisationId))
        .pipe(Effect.map((rows) => rows.map(({ repository }) => repository))),
    checkpoint: (organisationId, repository) =>
      db
        .select({ observedThrough: sqlite.githubPollCheckpoints.observedThrough })
        .from(sqlite.githubPollCheckpoints)
        .where(queries.checkpoint(organisationId, repository))
        .pipe(Effect.map(([previous]) => previous?.observedThrough ?? null)),
    advanceCheckpoint: (organisationId, repository, observedThrough) =>
      db
        .insert(sqlite.githubPollCheckpoints)
        .values({ organisationId, repository, observedThrough })
        .onConflictDoUpdate({
          target: [
            sqlite.githubPollCheckpoints.organisationId,
            sqlite.githubPollCheckpoints.repository,
          ],
          set: {
            observedThrough: sql`max(${sqlite.githubPollCheckpoints.observedThrough}, excluded.observed_through)`,
          },
        })
        .pipe(Effect.asVoid),
    repositoryCount: (organisationId, policy) =>
      db
        .select({
          total: sql<number>`count(distinct ${sqlite.projectRepositories.repository})`,
        })
        .from(sqlite.projectRepositories)
        .where(
          queries.visibleRepositories(
            organisationId,
            policy ? readableProjectIdsSqlite({ organisationId }, policy) : undefined,
          ),
        )
        .pipe(Effect.map(([repository]) => repository?.total ?? 0)),
    pullRequestCount: (organisationId, policy) =>
      db
        .select({
          total: sql<number>`count(*)`,
        })
        .from(sqlite.pullRequests)
        .where(
          queries.visiblePullRequests(
            organisationId,
            policy ? readableIssueIdsSqlite({ organisationId }, policy) : undefined,
          ),
        )
        .pipe(Effect.map(([pulls]) => pulls?.total ?? 0)),
  };
}
