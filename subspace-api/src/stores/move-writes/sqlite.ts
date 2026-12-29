import { allocateRankWith } from "../issue-page/ranks";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { supersedePendingApprovalsSqlite } from "../decision-writes/sqlite";
import { fleetOwnershipSqlite } from "../fleet-ownership/sqlite";
import { humanApprovalReadsSqlite } from "../human-approvals/sqlite";
import { issueActivityInput } from "../issue-activity/activity";
import {
  type SqliteIssueTransaction,
  type AppendSqliteIssueActivity,
  type IssueActivityPublisher,
  type SqliteIssueActivity,
} from "../issue-activity/sqlite";
import { issueDetailSqlite } from "../issue-detail/sqlite";
import { lookupIssueSqlite } from "../issue-lookup/sqlite";
import { movePlanningSqlite } from "../move-planning/sqlite";
import { sqliteTrackerRefreshStore } from "../tracker-refresh/sqlite";
import type { MoveChange, MoveWriteStore } from "./contract";
import { type MoveRequest, moveIssueWith } from "./policy";

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/**
 * The SQLite move statements, inside the caller's BEGIN IMMEDIATE transaction. That transaction
 * holds the write lock, so no row lock is taken here. Activity goes through `append`, which
 * records the audit, inbox and live rows in that transaction.
 */
export function moveWritesSqlite(
  tx: SqliteIssueTransaction,
  member: Member,
  append: AppendSqliteIssueActivity,
  publishAfterCommit: IssueActivityPublisher,
): MoveWriteStore {
  const org = canonical(member.organisationId);
  return {
    allocateRank: allocateRankWith(org, (query) => tx.all(query)),
    plan: movePlanningSqlite(tx),
    fleet: fleetOwnershipSqlite(tx),
    approvals: humanApprovalReadsSqlite(tx, member),
    trackers: sqliteTrackerRefreshStore(tx, member, append),
    lockOrganisation: () => Effect.void,
    issue: (reference) =>
      Effect.map(lookupIssueSqlite(tx, org, reference), (row) =>
        row ? { id: row.id, parentId: row.parentId } : undefined,
      ),
    supersedePending: (projectId, issueIds) =>
      supersedePendingApprovalsSqlite(
        tx,
        member,
        append,
        publishAfterCommit,
        projectId,
        issueIds,
      ).pipe(Effect.asVoid),
    addAliases: (aliases) =>
      tx
        .insert(sqlite.issueAliases)
        .values(
          aliases.map((alias) => ({
            organisationId: org,
            identifier: alias.identifier,
            issueId: canonical(alias.issueId),
          })),
        )
        .pipe(Effect.asVoid),
    moveIssue: (issueId, change) =>
      tx
        .update(sqlite.issues)
        .set(moveChangeValues(change))
        .where(and(eq(sqlite.issues.organisationId, org), eq(sqlite.issues.id, canonical(issueId))))
        .pipe(Effect.asVoid),
    recordMoved: (issueId, data) =>
      append(issueActivityInput(member, canonical(issueId), "issue.moved", data)).pipe(
        Effect.asVoid,
      ),
    setNextIssueNumber: (projectId, nextIssueNumber) =>
      tx
        .update(sqlite.projects)
        .set({ nextIssueNumber })
        .where(
          and(
            eq(sqlite.projects.organisationId, org),
            eq(sqlite.projects.id, canonical(projectId)),
          ),
        )
        .pipe(Effect.asVoid),
  };
}

function moveChangeValues(change: MoveChange) {
  const { projectId, stateId, ...plain } = change;
  return {
    ...plain,
    projectId: canonical(projectId),
    stateId: canonical(stateId),
    updatedAt: sqlite.epochMilliseconds,
    lastActivityAt: sqlite.epochMilliseconds,
  };
}

/**
 * Moves an issue subtree and returns the moved issue's detail. The lock, the revalidated plan, the
 * rows, the activity and the detail share one BEGIN IMMEDIATE transaction. Published events go out
 * only after it commits; a failure rolls back every row and suppresses every event.
 */
export function moveIssueSqlite(
  activity: SqliteIssueActivity,
  member: Member,
  reference: string,
  input: MoveRequest,
) {
  return activity.withIssueActivity((tx, append) =>
    Effect.gen(function* () {
      const moved = yield* moveIssueWith(
        moveWritesSqlite(tx, member, append, activity.publishAfterCommit),
        member,
        reference,
        input,
      );
      return { issue: yield* issueDetailSqlite(tx, member, moved.id), moved: moved.moved };
    }),
  );
}
