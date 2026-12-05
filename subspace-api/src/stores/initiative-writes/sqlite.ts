import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { recordAuditSqlite } from "../audit/sqlite";
import { fleetExistsSqlite } from "../fleet-lookup/sqlite";
import { sqliteRows } from "../fleet-reads/queries";
import { fleetOwnershipSqlite } from "../fleet-ownership/sqlite";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { requireInitiativeAdministrator } from "../initiative-members/policy";
import { rosterEditsSqlite } from "../initiative-members/sqlite";
import { initiativeMembershipScope } from "../initiative-members/query";
import { initiativeRowsOf } from "../initiative-reads/reads";
import { loadInitiativeRowsSqlite, readInitiativeInSqlite } from "../initiative-reads/sqlite";
import { type SqliteIssueActivity } from "../issue-activity/sqlite";
import { editInitiativeCatalogue } from "../initiative-repositories";
import type { InitiativeChanges, InitiativeEdits, InitiativeWriteStore } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];
const membershipScope = initiativeMembershipScope(sqlite);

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
    fleetExists: (organisationId, id) => fleetExistsSqlite(tx, organisationId, id),
    repositories: editInitiativeCatalogue(sqliteRows(tx), (query) => tx.run(query)),
    replaceFleetLinks: (organisationId, initiativeId, fleetIds) =>
      Effect.gen(function* () {
        yield* tx
          .delete(sqlite.initiativeFleets)
          .where(
            and(
              eq(sqlite.initiativeFleets.organisationId, organisationId),
              eq(sqlite.initiativeFleets.initiativeId, initiativeId),
            ),
          );
        if (fleetIds.length)
          yield* tx
            .insert(sqlite.initiativeFleets)
            .values(fleetIds.map((fleetId) => ({ organisationId, initiativeId, fleetId })));
      }),
    memberships: (organisationId, initiativeId) =>
      tx
        .select({
          userId: sqlite.initiativeMemberships.userId,
          role: sqlite.initiativeMemberships.role,
        })
        .from(sqlite.initiativeMemberships)
        .where(membershipScope(organisationId, initiativeId)),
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
        .values(userIds.map((userId) => ({ organisationId, initiativeId, userId })))
        .pipe(Effect.asVoid, Effect.andThen(accessChanged)),
    deleteMemberships: (organisationId, initiativeId, userIds) =>
      tx
        .delete(sqlite.initiativeMemberships)
        .where(
          and(
            membershipScope(organisationId, initiativeId),
            inArray(sqlite.initiativeMemberships.userId, [...userIds]),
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
export function initiativeWritesSqlite(activity: SqliteIssueActivity): InitiativeWriteStore {
  return {
    transaction: (work, organisationId) =>
      activity.db.transaction((tx) =>
        work(initiativeEditsSqlite(tx, activity.publishAccessChanged(organisationId))),
      ),
  };
}
