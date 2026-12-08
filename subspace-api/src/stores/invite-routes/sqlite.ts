import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { type SqliteDatabase, sqliteReadSnapshot } from "../../db/sqlite";
import * as schema from "../../db/sqlite-schema";
import { agentCredentials, epochMilliseconds, pairingInvites, users } from "../../db/sqlite-schema";
import { recordAuditSqlite } from "../audit/sqlite";
import { pairingInviteEditsSqlite } from "../pairing-invite-ops/sqlite";
import { callerRecheckSqlite, peopleLookupSqlite } from "../people/sqlite";
import type { InviteRouteEdits, InviteRouteStore } from "./contract";
import { inviteRouteQueries } from "./query";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

const query = inviteRouteQueries(schema, epochMilliseconds);

/**
 * The SQLite operations of an invite route's transaction, in the caller's BEGIN IMMEDIATE
 * transaction, which holds the database's write lock for its whole length.
 */
export function inviteRouteEditsSqlite(tx: SqliteTransaction): InviteRouteEdits {
  return {
    ...pairingInviteEditsSqlite(tx),
    callerRecheck: callerRecheckSqlite(tx),
    people: peopleLookupSqlite(tx),
    audit: (actor, fields) => Effect.asVoid(recordAuditSqlite(tx, actor, fields)),
    requestInvite: (organisationId, requestId) =>
      tx
        .select({ memberId: pairingInvites.userId })
        .from(pairingInvites)
        .where(query.byId(organisationId, requestId))
        .pipe(Effect.map(([row]) => row)),
    inviteRow: (organisationId, inviteId) =>
      tx
        .select()
        .from(pairingInvites)
        .where(query.byId(organisationId, inviteId))
        .pipe(Effect.map(([row]) => row)),
    revokePendingInvite: (organisationId, inviteId, now) =>
      tx
        .update(pairingInvites)
        .set({ revokedAt: now })
        .where(and(query.byId(organisationId, inviteId), query.pending))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    revokeOwnPendingInvite: (organisationId, inviteId, userId, now) =>
      tx
        .update(pairingInvites)
        .set({ revokedAt: now })
        .where(and(query.own(organisationId, inviteId, userId), query.pending))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    redeemedDevice: (organisationId, inviteId) =>
      tx
        .select(query.fields.redeemedDevice)
        .from(agentCredentials)
        .where(query.redeemedDevice(organisationId, inviteId))
        .pipe(Effect.map(([row]) => row)),
    recordNetwork: (inviteId, network) =>
      Effect.asVoid(
        tx
          .update(pairingInvites)
          .set({
            headscaleKeyId: network.keyId,
            headscaleCoordinator: network.coordinator,
            headscaleOperator: network.operator,
          })
          .where(eq(pairingInvites.id, inviteId)),
      ),
    networkInvite: (organisationId, coordinator, keyId) =>
      tx
        .select()
        .from(pairingInvites)
        .where(query.network(organisationId, coordinator, keyId))
        .pipe(Effect.map(([row]) => row)),
  };
}

export function inviteRouteStoreSqlite(db: SqliteDatabase): InviteRouteStore {
  return {
    pendingInvites: (organisationId) =>
      db
        .select(query.fields)
        .from(pairingInvites)
        .leftJoin(agentCredentials, query.deviceJoin)
        .leftJoin(users, query.issuerJoin)
        .where(query.list(organisationId))
        .orderBy(...query.order),
    snapshot: (work) =>
      sqliteReadSnapshot(db.transaction((tx) => work(inviteRouteEditsSqlite(tx)))),
    transaction: (work) => db.transaction((tx) => work(inviteRouteEditsSqlite(tx))),
  };
}
