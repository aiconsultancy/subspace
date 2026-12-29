import { directorySearch, sqliteRawLiteralSearch } from "../../db/literal-search";
import { and, asc } from "drizzle-orm";
import { Effect } from "effect";
import { sqliteReadSnapshot, type SqliteDatabase } from "../../db/sqlite";
import {
  epochMilliseconds,
  initiativeMemberships,
  initiatives,
  memberActivity,
  projects,
  projectMemberships,
  users,
} from "../../db/sqlite-schema";
import { sqliteComparisonKey } from "../../db/sqlite-lowercase";
import { recordAuditSqlite } from "../audit/sqlite";
import { initiativeGrantQueries, projectGrantQueries } from "../initiative-access/query";
import { type SqliteIssueActivity } from "../issue-activity/sqlite";
import type { RosterEdits, RosterStore } from "./contract";
import { rosterQueries } from "./query";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

const grants = initiativeGrantQueries({ initiatives, initiativeMemberships });
const projectGrants = projectGrantQueries({ projects, projectMemberships });
const query = rosterQueries({
  users,
  initiatives,
  initiativeMemberships,
  memberActivity,
  projects,
  projectMemberships,
});

/**
 * The roster reads and writes inside the caller's transaction. `accessChanged` is the after-commit
 * signal for a membership row written, where PostgreSQL's membership trigger sends its own.
 */
export function rosterEditsSqlite(
  tx: SqliteTransaction,
  accessChanged: Effect.Effect<void>,
): RosterEdits {
  return {
    actor: (organisationId, userId) =>
      tx
        .select(query.actorFields)
        .from(users)
        .where(query.actor(organisationId, userId))
        .pipe(Effect.map(([row]) => row)),
    initiative: (organisationId, id) =>
      tx
        .select()
        .from(initiatives)
        .where(query.initiativeScope(organisationId, id))
        .pipe(Effect.map(([row]) => row)),
    roster: (organisationId, initiativeId, after, take) =>
      tx
        .select(query.rosterFields)
        .from(initiativeMemberships)
        .innerJoin(users, query.rosterJoin)
        .where(query.roster(organisationId, initiativeId, after))
        .orderBy(query.rosterOrder)
        .limit(take),
    membership: (organisationId, initiativeId, userId) =>
      tx
        .select(query.membershipFields)
        .from(initiativeMemberships)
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
        .update(initiatives)
        .set({ version, updatedAt: epochMilliseconds })
        .where(query.initiativeScope(organisationId, id))
        .pipe(Effect.asVoid),
    audit: (actor, fields) => recordAuditSqlite(tx, actor, fields).pipe(Effect.asVoid),
    people: (organisationId, scope, after, take) =>
      tx
        .select(query.peopleFields(scope.useTokenRole))
        .from(users)
        .leftJoin(memberActivity, query.peopleActivityJoin)
        .where(
          and(
            query.people(organisationId, scope),
            directorySearch(users, sqliteRawLiteralSearch, scope.q),
          ),
        )
        .pipe(
          Effect.map((rows) => {
            // PostgreSQL's C collation compares UTF-8 bytes, not JavaScript's UTF-16 units.
            const anchor = after === undefined ? undefined : Buffer.from(after);
            return rows
              .map((row) => {
                const key = `${sqliteComparisonKey(row.displayName)}:${row.id}`;
                return { row: { ...row, key }, bytes: Buffer.from(key) };
              })
              .filter(({ bytes }) => anchor === undefined || bytes.compare(anchor) > 0)
              .sort((a, b) => a.bytes.compare(b.bytes))
              .slice(0, take)
              .map(({ row }) => row);
          }),
        ),
    personMemberships: (organisationId, userIds) =>
      tx
        .select(grants.memberships)
        .from(initiativeMemberships)
        .where(grants.membershipScope(organisationId, userIds))
        .orderBy(asc(initiativeMemberships.initiativeId)),
    personProjectMemberships: (organisationId, userIds) =>
      tx
        .select(projectGrants.selection)
        .from(projectMemberships)
        .innerJoin(projects, projectGrants.join)
        .where(projectGrants.scope(organisationId, userIds))
        .orderBy(asc(projectMemberships.projectId)),
    personOwnerships: (organisationId, userIds) =>
      tx
        .select(query.ownershipFields)
        .from(initiatives)
        .where(query.ownership(organisationId, userIds))
        .orderBy(asc(initiatives.id)),
  };
}

/**
 * The SQLite roster store. A read is one deferred snapshot. A write is a BEGIN IMMEDIATE
 * transaction, which holds the write lock from its first read to commit, and it publishes the
 * access change only when that commit lands.
 */
export function rosterStoreSqlite(activity: SqliteIssueActivity): RosterStore {
  return {
    transaction: (work, organisationId, kind) => {
      if (kind === "read")
        return sqliteReadSnapshot(
          activity.db.transaction((tx) => work(rosterEditsSqlite(tx, Effect.void))),
        );
      return activity.db.transaction((tx) =>
        work(rosterEditsSqlite(tx, activity.publishAccessChanged(organisationId))),
      );
    },
  };
}
