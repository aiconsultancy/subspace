import { and, desc, eq, gt, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { type SqliteDatabase, sqliteReadSnapshot } from "../../db/sqlite";
import { agentCredentials, epochMilliseconds, pairingInvites, users } from "../../db/sqlite-schema";
import { recordAuditSqlite } from "../audit/sqlite";
import { pairingInviteEditsSqlite } from "../pairing-invite-ops/sqlite";
import { callerRecheckSqlite, peopleLookupSqlite } from "../people/sqlite";
import type { InviteRouteEdits, InviteRouteStore } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/** Whether a stored invite still pairs a device, by the database's clock. */
const pending = and(
  isNull(pairingInvites.redeemedAt),
  isNull(pairingInvites.revokedAt),
  gt(pairingInvites.expiresAt, epochMilliseconds),
);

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
        .where(
          and(
            eq(pairingInvites.organisationId, canonical(organisationId)),
            eq(pairingInvites.id, canonical(requestId)),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    inviteRow: (organisationId, inviteId) =>
      tx
        .select()
        .from(pairingInvites)
        .where(
          and(
            eq(pairingInvites.organisationId, canonical(organisationId)),
            eq(pairingInvites.id, canonical(inviteId)),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    revokePendingInvite: (organisationId, inviteId, now) => {
      const where = and(
        eq(pairingInvites.organisationId, canonical(organisationId)),
        eq(pairingInvites.id, canonical(inviteId)),
      );
      return tx
        .update(pairingInvites)
        .set({ revokedAt: now })
        .where(and(where, pending))
        .returning()
        .pipe(Effect.map(([row]) => row));
    },
    recordNetwork: (inviteId, network) =>
      Effect.asVoid(
        tx
          .update(pairingInvites)
          .set({
            headscaleKeyId: network.keyId,
            headscaleCoordinator: network.coordinator,
            headscaleOperator: network.operator,
          })
          .where(eq(pairingInvites.id, canonical(inviteId))),
      ),
    networkInvite: (organisationId, coordinator, keyId) =>
      tx
        .select()
        .from(pairingInvites)
        .where(
          and(
            eq(pairingInvites.organisationId, canonical(organisationId)),
            eq(pairingInvites.headscaleCoordinator, coordinator),
            eq(pairingInvites.headscaleKeyId, keyId),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
  };
}

export function inviteRouteStoreSqlite(db: SqliteDatabase): InviteRouteStore {
  return {
    pendingInvites: (organisationId) =>
      db
        .select({
          invite: pairingInvites,
          device: { id: agentCredentials.id, revokedAt: agentCredentials.revokedAt },
          issuer: {
            id: users.id,
            active: users.active,
            agentRank: users.agentRank,
            role: users.role,
            tokenRole: users.tokenRole,
          },
        })
        .from(pairingInvites)
        .leftJoin(
          agentCredentials,
          and(
            eq(agentCredentials.organisationId, pairingInvites.organisationId),
            eq(agentCredentials.id, pairingInvites.createdByCredentialId),
          ),
        )
        .leftJoin(
          users,
          and(
            eq(users.organisationId, pairingInvites.organisationId),
            eq(users.id, pairingInvites.createdById),
          ),
        )
        .where(and(eq(pairingInvites.organisationId, canonical(organisationId)), pending))
        .orderBy(desc(pairingInvites.createdAt), desc(pairingInvites.id)),
    snapshot: (work) =>
      sqliteReadSnapshot(db.transaction((tx) => work(inviteRouteEditsSqlite(tx)))),
    transaction: (work) => db.transaction((tx) => work(inviteRouteEditsSqlite(tx))),
  };
}
