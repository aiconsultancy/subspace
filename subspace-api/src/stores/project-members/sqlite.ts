import { Effect } from "effect";
import { sqliteReadSnapshot, type SqliteDatabase } from "../../db/sqlite";
import {
  epochMilliseconds,
  issues,
  states,
  projectUpdates,
  projectMemberships,
  projectChatTopics,
  projects,
  users,
} from "../../db/sqlite-schema";
import { recordAuditSqlite } from "../audit/sqlite";
import { type SqliteIssueActivity } from "../issue-activity/sqlite";
import type { ChatCount, ProjectRosterEdits, ProjectRosterStore } from "./contract";
import { rosterEditsSqlite as initiativeEdits } from "../initiative-members/sqlite";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { rosterQueries } from "./query";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

const query = rosterQueries({
  users,
  projects,
  projectMemberships,
  projectChatTopics,
  issues,
  states,
  projectUpdates,
});

/**
 * The roster reads and writes inside the caller's transaction. `accessChanged` is the after-commit
 * signal for a membership row written, where PostgreSQL's membership trigger sends its own.
 */
export function projectRosterEditsSqlite(
  tx: SqliteTransaction,
  accessChanged: Effect.Effect<void>,
): ProjectRosterEdits {
  return {
    scopedPolicy: sqliteInitiativeAuthorisation(tx).scoped,
    chatCounts: (organisationId, projectId) =>
      tx.all<ChatCount>(query.chatCounts(organisationId, projectId)),
    chatUpdate: (organisationId, projectId) =>
      tx
        .all<{ body: string }>(query.chatUpdate(organisationId, projectId))
        .pipe(Effect.map(([row]) => row?.body ?? null)),
    topics: (organisationId, projectId, userId) =>
      tx
        .select(query.topicFields)
        .from(projectChatTopics)
        .where(query.topicScope(organisationId, projectId, userId))
        .pipe(Effect.map(([row]) => row?.topics ?? [])),
    setTopics: (organisationId, projectId, userId, topics) =>
      tx.run(query.setTopics(organisationId, projectId, userId, topics)).pipe(Effect.asVoid),
    actor: (organisationId, userId) =>
      tx
        .select(query.actorFields)
        .from(users)
        .where(query.actor(organisationId, userId))
        .pipe(Effect.map(([row]) => row)),
    initiative: initiativeEdits(tx, Effect.void).initiative,
    project: (organisationId, id) =>
      tx
        .select()
        .from(projects)
        .where(query.projectScope(organisationId, id))
        .pipe(Effect.map(([row]) => row)),
    roster: (organisationId, initiativeId, after, take) =>
      tx
        .select(query.rosterFields)
        .from(projectMemberships)
        .innerJoin(users, query.rosterJoin)
        .where(query.roster(organisationId, initiativeId, after))
        .orderBy(query.rosterOrder)
        .limit(take),
    membership: (organisationId, initiativeId, userId) =>
      tx
        .select(query.membershipFields)
        .from(projectMemberships)
        .where(query.membership(organisationId, initiativeId, userId))
        .pipe(Effect.map(([row]) => row?.role)),
    activeUser: (organisationId, userId) =>
      tx
        .select(query.activeUserFields)
        .from(users)
        .where(query.activeUser(organisationId, userId))
        .pipe(Effect.map(([row]) => row)),
    upsertMembership: (organisationId, initiativeId, userId, role) =>
      tx
        .run(query.upsertMembership(organisationId, initiativeId, userId, role))
        .pipe(Effect.asVoid, Effect.andThen(accessChanged)),
    deleteMembership: (organisationId, initiativeId, userId) =>
      tx
        .run(query.deleteMembership(organisationId, initiativeId, userId))
        .pipe(Effect.asVoid, Effect.andThen(accessChanged)),
    setVersion: (organisationId, id, version) =>
      tx
        .update(projects)
        .set({ version, updatedAt: epochMilliseconds })
        .where(query.projectScope(organisationId, id))
        .pipe(Effect.asVoid),
    audit: (actor, fields) => recordAuditSqlite(tx, actor, fields).pipe(Effect.asVoid),
  };
}

/**
 * The SQLite roster store. A read is one deferred snapshot. A write is a BEGIN IMMEDIATE
 * transaction, which holds the write lock from its first read to commit, and it publishes the
 * access change only when that commit lands.
 */
export function projectRosterStoreSqlite(activity: SqliteIssueActivity): ProjectRosterStore {
  return {
    transaction: (work, organisationId, kind) => {
      if (kind === "read")
        return sqliteReadSnapshot(
          activity.db.transaction((tx) => work(projectRosterEditsSqlite(tx, Effect.void))),
        );
      return activity.db.transaction((tx) =>
        work(projectRosterEditsSqlite(tx, activity.publishAccessChanged(organisationId))),
      );
    },
  };
}
