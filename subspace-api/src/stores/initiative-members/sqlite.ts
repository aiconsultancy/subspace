import { and, asc, eq, gt, inArray, isNull, notExists, sql } from "drizzle-orm";
import { Effect } from "effect";
import { sqliteReadSnapshot, type SqliteDatabase } from "../../db/sqlite";
import {
  epochMilliseconds,
  initiativeMemberships,
  initiatives,
  memberActivity as sqliteMemberActivity,
  users,
} from "../../db/sqlite-schema";
import { sqliteComparisonKey } from "../../db/sqlite-lowercase";
import { recordAuditSqlite } from "../audit/sqlite";
import { type IssueActivityPublisher, publishAccessChangedSqlite } from "../issue-activity/sqlite";
import type { RosterEdits, RosterStore } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUIDs; PostgreSQL compares them without regard to case.
const canonical = (id: string) => id.toLowerCase();

/**
 * The roster reads and writes inside the caller's transaction. `accessChanged` is the after-commit
 * signal for a membership row written, where PostgreSQL's membership trigger sends its own.
 */
export function rosterEditsSqlite(
  tx: SqliteTransaction,
  accessChanged: Effect.Effect<void>,
): RosterEdits {
  const scope = (organisationId: string, initiativeId: string, userId?: string) =>
    and(
      eq(initiativeMemberships.organisationId, canonical(organisationId)),
      eq(initiativeMemberships.initiativeId, canonical(initiativeId)),
      userId === undefined ? undefined : eq(initiativeMemberships.userId, canonical(userId)),
    );

  return {
    actor: (organisationId, userId) =>
      tx
        .select({
          role: users.role,
          tokenRole: users.tokenRole,
          agentRank: users.agentRank,
          active: users.active,
        })
        .from(users)
        .where(
          and(eq(users.organisationId, canonical(organisationId)), eq(users.id, canonical(userId))),
        )
        .pipe(Effect.map(([row]) => row)),
    initiative: (organisationId, id) =>
      tx
        .select()
        .from(initiatives)
        .where(
          and(
            eq(initiatives.organisationId, canonical(organisationId)),
            eq(initiatives.id, canonical(id)),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    roster: (organisationId, initiativeId, after, take) =>
      tx
        .select({
          userId: initiativeMemberships.userId,
          role: initiativeMemberships.role,
          displayName: users.displayName,
        })
        .from(initiativeMemberships)
        .innerJoin(
          users,
          and(
            eq(users.id, initiativeMemberships.userId),
            eq(users.organisationId, initiativeMemberships.organisationId),
          ),
        )
        .where(
          and(
            scope(organisationId, initiativeId),
            after === undefined ? undefined : gt(initiativeMemberships.userId, canonical(after)),
          ),
        )
        .orderBy(asc(initiativeMemberships.userId))
        .limit(take),
    membership: (organisationId, initiativeId, userId) =>
      tx
        .select({ role: initiativeMemberships.role })
        .from(initiativeMemberships)
        .where(scope(organisationId, initiativeId, userId))
        .pipe(Effect.map(([row]) => row?.role)),
    activeUser: (organisationId, userId) =>
      tx
        .select({ userId: users.id, displayName: users.displayName })
        .from(users)
        .where(
          and(
            eq(users.organisationId, canonical(organisationId)),
            eq(users.id, canonical(userId)),
            eq(users.active, true),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    upsertMembership: (organisationId, initiativeId, userId, role) =>
      tx
        .insert(initiativeMemberships)
        .values({
          organisationId: canonical(organisationId),
          initiativeId: canonical(initiativeId),
          userId: canonical(userId),
          role,
        })
        .onConflictDoUpdate({
          target: [
            initiativeMemberships.organisationId,
            initiativeMemberships.initiativeId,
            initiativeMemberships.userId,
          ],
          set: { role },
        })
        .pipe(Effect.asVoid, Effect.andThen(accessChanged)),
    deleteMembership: (organisationId, initiativeId, userId) =>
      tx
        .delete(initiativeMemberships)
        .where(scope(organisationId, initiativeId, userId))
        .pipe(Effect.asVoid, Effect.andThen(accessChanged)),
    setVersion: (organisationId, id, version) =>
      tx
        .update(initiatives)
        .set({ version, updatedAt: epochMilliseconds })
        .where(
          and(
            eq(initiatives.organisationId, canonical(organisationId)),
            eq(initiatives.id, canonical(id)),
          ),
        )
        .pipe(Effect.asVoid),
    audit: (actor, fields) => recordAuditSqlite(tx, actor, fields).pipe(Effect.asVoid),
    people: (organisationId, withoutAccess) =>
      tx
        .select({
          id: users.id,
          displayName: users.displayName,
          username: users.username,
          email: users.email,
          lastActiveAt: sqliteMemberActivity.lastActiveAt,
        })
        .from(users)
        .leftJoin(
          sqliteMemberActivity,
          and(
            eq(sqliteMemberActivity.organisationId, users.organisationId),
            eq(sqliteMemberActivity.userId, users.id),
          ),
        )
        .where(
          and(
            eq(users.organisationId, canonical(organisationId)),
            eq(users.active, true),
            isNull(users.agentRank),
            withoutAccess
              ? notExists(
                  tx
                    .select({ one: sql`1` })
                    .from(initiativeMemberships)
                    .where(
                      and(
                        eq(initiativeMemberships.organisationId, canonical(organisationId)),
                        eq(initiativeMemberships.userId, users.id),
                      ),
                    ),
                )
              : undefined,
            withoutAccess
              ? notExists(
                  tx
                    .select({ one: sql`1` })
                    .from(initiatives)
                    .where(
                      and(
                        eq(initiatives.organisationId, canonical(organisationId)),
                        eq(initiatives.ownerId, users.id),
                      ),
                    ),
                )
              : undefined,
          ),
        )
        .pipe(
          Effect.map((rows) =>
            rows.map((row) => ({
              ...row,
              key: `${sqliteComparisonKey(row.displayName)}:${row.id}`,
            })),
          ),
        ),
    personMemberships: (organisationId, userIds) =>
      tx
        .select({
          userId: initiativeMemberships.userId,
          initiativeId: initiativeMemberships.initiativeId,
          role: initiativeMemberships.role,
        })
        .from(initiativeMemberships)
        .where(
          and(
            eq(initiativeMemberships.organisationId, canonical(organisationId)),
            inArray(initiativeMemberships.userId, userIds.map(canonical)),
          ),
        )
        .orderBy(asc(initiativeMemberships.initiativeId)),
    personOwnerships: (organisationId, userIds) =>
      tx
        .select({ userId: initiatives.ownerId, id: initiatives.id })
        .from(initiatives)
        .where(
          and(
            eq(initiatives.organisationId, canonical(organisationId)),
            inArray(initiatives.ownerId, userIds.map(canonical)),
          ),
        )
        .orderBy(asc(initiatives.id)),
  };
}

/**
 * The SQLite roster store. A read is one deferred snapshot. A write is a BEGIN IMMEDIATE
 * transaction, which holds the write lock from its first read to commit, and it publishes the
 * access change only when that commit lands.
 */
export function rosterStoreSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
): RosterStore {
  return {
    transaction: (work, organisationId, kind) => {
      if (kind === "read")
        return sqliteReadSnapshot(db.transaction((tx) => work(rosterEditsSqlite(tx, Effect.void))));
      return db.transaction((tx) =>
        work(rosterEditsSqlite(tx, publishAccessChangedSqlite(db, publish, organisationId))),
      );
    },
  };
}
