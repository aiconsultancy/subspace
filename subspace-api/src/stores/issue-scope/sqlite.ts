import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import * as sqlite from "../../db/sqlite-schema";
import {
  type AppendSqliteIssueActivity,
  type SqliteIssueTransaction,
  touchIssueSqlite,
} from "../issue-activity/sqlite";
import { lookupIssueSqlite } from "../issue-lookup/sqlite";
import { projectAccessSqlite } from "../project-access/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import type { IssueScopeReads, IssueScopeWrites } from "./contract";

/** The issue, project and profile reads, inside the caller's read snapshot or transaction. */
export function issueScopeReadsSqlite(tx: SqliteIssueTransaction): IssueScopeReads {
  return {
    ...projectAccessSqlite(tx),
    projectLookup: (organisationId, reference, policy) =>
      lookupProjectSqlite(tx, organisationId, reference, policy),
    issueByReference: (organisationId, reference) =>
      lookupIssueSqlite(tx, organisationId, reference),
    profiles: (organisationId, userIds) =>
      tx
        .select()
        .from(sqlite.users)
        .where(
          and(
            eq(sqlite.users.organisationId, organisationId),
            inArray(sqlite.users.id, [...userIds]),
          ),
        ),
  };
}

/**
 * The issue locks and activity inside one SQLite write transaction. Activity goes through
 * `append`, which records the audit, inbox and live rows in that transaction and publishes after
 * it commits.
 */
export function issueScopeWritesSqlite(
  tx: SqliteIssueTransaction,
  append: AppendSqliteIssueActivity,
): IssueScopeWrites {
  return {
    ...issueScopeReadsSqlite(tx),
    // BEGIN IMMEDIATE holds the write lock for the whole transaction, so the issue needs no row lock.
    lockIssues: () => Effect.void,
    // Resolution used this transaction and tenant; BEGIN IMMEDIATE keeps that row unchanged.
    lockIssue: (_organisationId, resolved) => Effect.succeed(resolved),
    touchIssue: (organisationId, issueId) => touchIssueSqlite(tx, organisationId, issueId),
    recordActivity: (activity) => append(activity).pipe(Effect.asVoid),
  };
}
