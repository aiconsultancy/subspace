import { and, asc, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import * as sqlite from "../../db/sqlite-schema";
import { type Member } from "../../identity";
import { issueActivityInput } from "../issue-activity/activity";
import { type SqliteIssueTransaction, withSqliteIssueActivity } from "../issue-activity/sqlite";
import { lookupIssueSqlite } from "../issue-lookup/sqlite";
import type { TrackerRefreshStore } from "./contract";

type AppendActivity = Parameters<Parameters<typeof withSqliteIssueActivity>[2]>[1];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/**
 * The SQLite tracker statements, inside the caller's write transaction. The write lock is already
 * held, so no row lock is taken. Activity goes through `append`, which records it in that transaction.
 */
export function sqliteTrackerRefreshStore(
  tx: SqliteIssueTransaction,
  member: Pick<Member, "organisationId" | "source" | "relayedCrew"> & { id: string | null },
  append: AppendActivity,
): TrackerRefreshStore {
  const org = canonical(member.organisationId);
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
            eq(sqlite.issues.parentId, canonical(issueId)),
            isNull(sqlite.issues.archivedAt),
          ),
        )
        .pipe(Effect.map((rows) => rows.map(({ type }) => type))),
    stateOfType: (projectId, type) =>
      tx
        .select()
        .from(sqlite.states)
        .where(
          and(
            eq(sqlite.states.organisationId, org),
            eq(sqlite.states.projectId, canonical(projectId)),
            eq(sqlite.states.type, type),
          ),
        )
        .orderBy(asc(sqlite.states.position), asc(sqlite.states.id))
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
        .where(and(eq(sqlite.issues.organisationId, org), eq(sqlite.issues.id, canonical(issueId))))
        .pipe(Effect.asVoid),
    recordActivity: (issueId, kind, data) =>
      append(issueActivityInput(member, issueId, kind, data)).pipe(Effect.asVoid),
  };
}
