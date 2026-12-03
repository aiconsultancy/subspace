import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { recordAuditSqlite } from "../audit/sqlite";
import { fleetOwnershipSqlite } from "../fleet-ownership/sqlite";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { requireInitiativeAdministrator } from "../initiative-members/policy";
import { rosterEditsSqlite } from "../initiative-members/sqlite";
import { initiativeRowsOf } from "../initiative-reads/reads";
import { loadInitiativeRowsSqlite, readInitiativeInSqlite } from "../initiative-reads/sqlite";
import { type IssueActivityPublisher, publishAccessChangedSqlite } from "../issue-activity/sqlite";
import type { InitiativeChanges, InitiativeEdits, InitiativeWriteStore } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUIDs; PostgreSQL compares them without regard to case.
const canonical = (id: string) => id.toLowerCase();
const canonicalOptional = (id: string | null | undefined) => (id == null ? id : canonical(id));

function canonicalChanges(changes: InitiativeChanges): InitiativeChanges {
  return {
    ...changes,
    ownerId: changes.ownerId === undefined ? undefined : canonical(changes.ownerId),
    parentId: canonicalOptional(changes.parentId),
    fleetId: canonicalOptional(changes.fleetId),
  };
}

/**
 * The columns whose change PostgreSQL's initiatives trigger announces. A write sets one of them
 * only when the change names it, which is what the trigger's `UPDATE OF` list matches.
 */
const accessColumns = ["ownerId", "parentId", "fleetId", "archived"] as const;
const announcesAccess = (changes: InitiativeChanges) =>
  accessColumns.some((column) => changes[column] !== undefined);

/**
 * The initiative writes inside the caller's BEGIN IMMEDIATE transaction. That lock is held from
 * the first read to commit, so the rows that a refusal checks are the rows the write changes.
 * `accessChanged` is the after-commit signal PostgreSQL's triggers send for an access change. It
 * runs wherever such a write lands, and it is dropped if the transaction rolls back.
 */
export function initiativeEditsSqlite(
  tx: SqliteTransaction,
  accessChanged: Effect.Effect<void>,
): InitiativeEdits {
  const scope = (organisationId: string, initiativeId: string) =>
    and(
      eq(sqlite.initiativeMemberships.organisationId, canonical(organisationId)),
      eq(sqlite.initiativeMemberships.initiativeId, canonical(initiativeId)),
    );
  return {
    rows: (organisationId) => loadInitiativeRowsSqlite(tx, organisationId),
    policy: (member, rows) =>
      sqliteInitiativeAuthorisation(tx).load(member, initiativeRowsOf(rows)),
    requireAdmin: (member) =>
      requireInitiativeAdministrator(rosterEditsSqlite(tx, Effect.void), member),
    ownership: fleetOwnershipSqlite(tx),
    activeUsers: (organisationId, ids, humanOnly) =>
      tx
        .select({ id: sqlite.users.id })
        .from(sqlite.users)
        .where(
          and(
            eq(sqlite.users.organisationId, canonical(organisationId)),
            eq(sqlite.users.active, true),
            humanOnly ? isNull(sqlite.users.agentRank) : undefined,
            inArray(sqlite.users.id, ids.map(canonical)),
          ),
        ),
    fleet: (organisationId, id) =>
      tx
        .select({ id: sqlite.fleets.id })
        .from(sqlite.fleets)
        .where(
          and(
            eq(sqlite.fleets.organisationId, canonical(organisationId)),
            eq(sqlite.fleets.id, canonical(id)),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    memberships: (organisationId, initiativeId) =>
      tx
        .select({
          userId: sqlite.initiativeMemberships.userId,
          role: sqlite.initiativeMemberships.role,
        })
        .from(sqlite.initiativeMemberships)
        .where(scope(organisationId, initiativeId)),
    insertInitiative: (values) =>
      tx
        .insert(sqlite.initiatives)
        .values({
          ...values,
          organisationId: canonical(values.organisationId),
          ownerId: canonical(values.ownerId),
          parentId: canonicalOptional(values.parentId),
          fleetId: canonicalOptional(values.fleetId),
        })
        .returning()
        .pipe(
          Effect.tap(() => accessChanged),
          Effect.map(([row]) => row),
        ),
    insertMemberships: (organisationId, initiativeId, userIds) =>
      tx
        .insert(sqlite.initiativeMemberships)
        .values(
          userIds.map((userId) => ({
            organisationId: canonical(organisationId),
            initiativeId: canonical(initiativeId),
            userId: canonical(userId),
          })),
        )
        .pipe(Effect.asVoid, Effect.andThen(accessChanged)),
    deleteMemberships: (organisationId, initiativeId, userIds) =>
      tx
        .delete(sqlite.initiativeMemberships)
        .where(
          and(
            scope(organisationId, initiativeId),
            inArray(sqlite.initiativeMemberships.userId, userIds.map(canonical)),
          ),
        )
        .pipe(Effect.asVoid, Effect.andThen(accessChanged)),
    updateInitiative: (organisationId, id, changes) =>
      tx
        .update(sqlite.initiatives)
        .set({
          ...canonicalChanges(changes),
          version: sql`${sqlite.initiatives.version} + 1`,
          updatedAt: sqlite.epochMilliseconds,
        })
        .where(
          and(
            eq(sqlite.initiatives.organisationId, canonical(organisationId)),
            eq(sqlite.initiatives.id, canonical(id)),
          ),
        )
        .pipe(
          Effect.asVoid,
          Effect.andThen(announcesAccess(changes) ? accessChanged : Effect.void),
        ),
    audit: (actor, fields) => recordAuditSqlite(tx, actor, fields).pipe(Effect.asVoid),
    read: (member, id) => readInitiativeInSqlite(tx, member, id),
  };
}

/** The SQLite initiative writes. Each transaction is a BEGIN IMMEDIATE write lock on the database. */
export function initiativeWritesSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
): InitiativeWriteStore {
  return {
    transaction: (work, organisationId) =>
      db.transaction((tx) =>
        work(initiativeEditsSqlite(tx, publishAccessChangedSqlite(db, publish, organisationId))),
      ),
  };
}
