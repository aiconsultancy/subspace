import { and, eq, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { lockOrganisation } from "../../organisation-lock";
import * as schema from "../../schema";
import { agentCredentials, pairingInvites, users } from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import { pairingInviteEditsPostgres } from "../pairing-invite-ops/postgres";
import { callerRecheckPostgres, peopleLookupPostgres } from "../people/postgres";
import type { InviteRouteEdits, InviteRouteStore } from "./contract";
import { inviteRouteQueries } from "./query";

const query = inviteRouteQueries(schema, sql`clock_timestamp()`);

/**
 * The PostgreSQL operations of an invite route's transaction. The caller's organisation lock
 * serialises them; the issuer and the caller's rows are read `FOR SHARE`.
 */
export function inviteRouteEditsPostgres(tx: EffectPgDatabase): InviteRouteEdits {
  return {
    ...pairingInviteEditsPostgres(tx),
    callerRecheck: callerRecheckPostgres(tx),
    people: peopleLookupPostgres(tx),
    audit: (actor, fields) => Effect.asVoid(recordAuditPostgres(tx, actor, fields)),
    requestInvite: (organisationId, requestId) =>
      Effect.map(
        tx
          .select({ memberId: pairingInvites.userId })
          .from(pairingInvites)
          .where(query.byId(organisationId, requestId)),
        ([row]) => row,
      ),
    inviteRow: (organisationId, inviteId) =>
      Effect.map(
        tx.select().from(pairingInvites).where(query.byId(organisationId, inviteId)),
        ([row]) => row,
      ),
    revokePendingInvite: (organisationId, inviteId, now) =>
      Effect.map(
        tx
          .update(pairingInvites)
          .set({ revokedAt: now })
          .where(and(query.byId(organisationId, inviteId), query.pending))
          .returning(),
        ([row]) => row,
      ),
    revokeOwnPendingInvite: (organisationId, inviteId, userId, now) =>
      Effect.map(
        tx
          .update(pairingInvites)
          .set({ revokedAt: now })
          .where(and(query.own(organisationId, inviteId, userId), query.pending))
          .returning(),
        ([row]) => row,
      ),
    redeemedDevice: (organisationId, inviteId) =>
      Effect.map(
        tx
          .select(query.fields.redeemedDevice)
          .from(agentCredentials)
          .where(query.redeemedDevice(organisationId, inviteId)),
        ([row]) => row,
      ),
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
      Effect.map(
        tx
          .select()
          .from(pairingInvites)
          .where(query.network(organisationId, coordinator, keyId)),
        ([row]) => row,
      ),
  };
}

export function inviteRouteStorePostgres(db: EffectPgDatabase): InviteRouteStore {
  return {
    pendingInvites: (organisationId) =>
      db
        .select(query.fields)
        .from(pairingInvites)
        .leftJoin(agentCredentials, query.deviceJoin)
        .leftJoin(users, query.issuerJoin)
        .where(query.list(organisationId))
        .orderBy(...query.order),
    snapshot: (work) => db.transaction((tx) => work(inviteRouteEditsPostgres(tx))),
    transaction: (work, organisationId) =>
      db.transaction((tx) =>
        Effect.andThen(lockOrganisation(tx, organisationId), work(inviteRouteEditsPostgres(tx))),
      ),
  };
}
