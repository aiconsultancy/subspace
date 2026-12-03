import { and, eq, exists, inArray, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import {
  readableIssueIdsSqlite,
  readableProjectIdsSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import type { GithubPollStore } from "./contract";

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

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
        .innerJoin(
          sqlite.projects,
          and(
            eq(sqlite.projects.id, sqlite.projectRepositories.projectId),
            eq(sqlite.projects.organisationId, sqlite.projectRepositories.organisationId),
            isNull(sqlite.projects.archivedAt),
          ),
        )
        .where(eq(sqlite.projectRepositories.organisationId, canonical(organisationId)))
        .pipe(Effect.map((rows) => rows.map(({ repository }) => repository))),
    checkpoint: (organisationId, repository) =>
      db
        .select()
        .from(sqlite.githubPollCheckpoints)
        .where(
          and(
            eq(sqlite.githubPollCheckpoints.organisationId, canonical(organisationId)),
            eq(sqlite.githubPollCheckpoints.repository, repository),
          ),
        )
        .pipe(Effect.map(([previous]) => previous?.observedThrough ?? null)),
    advanceCheckpoint: (organisationId, repository, observedThrough) =>
      db
        .insert(sqlite.githubPollCheckpoints)
        .values({ organisationId: canonical(organisationId), repository, observedThrough })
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
    repositoryCount: (organisationId, policy) => {
      const organisation = canonical(organisationId);
      return db
        .select({
          total: sql<number>`count(distinct ${sqlite.projectRepositories.repository})`,
        })
        .from(sqlite.projectRepositories)
        .where(
          and(
            eq(sqlite.projectRepositories.organisationId, organisation),
            policy
              ? inArray(
                  sqlite.projectRepositories.projectId,
                  readableProjectIdsSqlite(db, { organisationId: organisation }, policy),
                )
              : undefined,
          ),
        )
        .pipe(Effect.map(([repository]) => repository?.total ?? 0));
    },
    pullRequestCount: (organisationId, policy) => {
      const organisation = canonical(organisationId);
      return db
        .select({
          total: sql<number>`count(*)`,
        })
        .from(sqlite.pullRequests)
        .where(
          and(
            eq(sqlite.pullRequests.organisationId, organisation),
            policy
              ? exists(
                  db
                    .select({ id: sqlite.pullRequestLinks.issueId })
                    .from(sqlite.pullRequestLinks)
                    .where(
                      and(
                        eq(sqlite.pullRequestLinks.organisationId, organisation),
                        eq(sqlite.pullRequestLinks.pullRequestId, sqlite.pullRequests.id),
                        eq(sqlite.pullRequestLinks.active, true),
                        inArray(
                          sqlite.pullRequestLinks.issueId,
                          readableIssueIdsSqlite(db, { organisationId: organisation }, policy),
                        ),
                      ),
                    ),
                )
              : undefined,
          ),
        )
        .pipe(Effect.map(([pulls]) => pulls?.total ?? 0));
    },
  };
}
