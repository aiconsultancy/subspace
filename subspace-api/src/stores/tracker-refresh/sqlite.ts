import { and, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { type Member } from "../../identity";
import * as sqlite from "../../db/sqlite-schema";
import { issueActivityInput } from "../issue-activity/activity";
import type { AppendSqliteIssueActivity, SqliteIssueTransaction } from "../issue-activity/sqlite";
import { lookupIssueSqlite } from "../issue-lookup/sqlite";
import { canonicalId, sqliteScopes } from "../workflow/scopes";
import type { TrackerRefreshStore } from "./contract";

/**
 * The SQLite tracker statements, inside the caller's write transaction. The write lock is already
 * held, so no row lock is taken. Activity goes through `append`, which records it in that transaction.
 */
export function sqliteTrackerRefreshStore(
  tx: SqliteIssueTransaction,
  member: Pick<Member, "organisationId" | "source" | "relayedCrew"> & { id: string | null },
  append: AppendSqliteIssueActivity,
): TrackerRefreshStore {
  const org = canonicalId(member.organisationId);
  return {
    issue: (issueId) => lookupIssueSqlite(tx, org, issueId),
    activeChildStates: (issueId) =>
      tx
        .select({ type: sqlite.states.type })
        .from(sqlite.issues)
        .innerJoin(
          sqlite.states,
          and(
            eq(sqlite.states.organisationId, org),
            eq(sqlite.states.id, sqlite.issues.stateId),
            eq(sqlite.states.projectId, sqlite.issues.projectId),
          ),
        )
        .where(
          and(
            eq(sqlite.issues.organisationId, org),
            eq(sqlite.issues.parentId, canonicalId(issueId)),
            isNull(sqlite.issues.archivedAt),
          ),
        )
        .pipe(Effect.map((rows) => rows.map(({ type }) => type))),
    stateOfType: (projectId, type) =>
      tx
        .select({ id: sqlite.states.id })
        .from(sqlite.states)
        .where(sqliteScopes.stateOfType(org, projectId, type))
        .orderBy(...sqliteScopes.stateOrder)
        .limit(1)
        .pipe(Effect.map(([row]) => row)),
    changeState: (issueId, change) =>
      tx
        .update(sqlite.issues)
        .set({
          ...change,
          updatedAt: sqlite.epochMilliseconds,
          lastActivityAt: sqlite.epochMilliseconds,
        })
        .where(
          and(eq(sqlite.issues.organisationId, org), eq(sqlite.issues.id, canonicalId(issueId))),
        )
        .pipe(Effect.asVoid),
    recordActivity: (issueId, kind, data) =>
      append(issueActivityInput(member, issueId, kind, data)).pipe(Effect.asVoid),
  };
}
