import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { lockOrganisation } from "../../organisation-lock";
import { agentCredentials, pairingInvites, users } from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import { pairingInviteEditsPostgres } from "../pairing-invite-ops/postgres";
import { callerRecheckPostgres, peopleLookupPostgres } from "../people/postgres";
import type { InviteRouteEdits, InviteRouteStore } from "./contract";

/** Whether a stored invite still pairs a device, by the database's clock. */
const pending = and(
  isNull(pairingInvites.redeemedAt),
  isNull(pairingInvites.revokedAt),
  gt(pairingInvites.expiresAt, sql`clock_timestamp()`),
);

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
          .where(
            and(
              eq(pairingInvites.organisationId, organisationId),
              eq(pairingInvites.id, requestId),
            ),
          ),
        ([row]) => row,
      ),
    inviteRow: (organisationId, inviteId) =>
      Effect.map(
        tx
          .select()
          .from(pairingInvites)
          .where(
            and(eq(pairingInvites.organisationId, organisationId), eq(pairingInvites.id, inviteId)),
          ),
        ([row]) => row,
      ),
    revokePendingInvite: (organisationId, inviteId, now) => {
      const where = and(
        eq(pairingInvites.organisationId, organisationId),
        eq(pairingInvites.id, inviteId),
      );
      return Effect.map(
        tx.update(pairingInvites).set({ revokedAt: now }).where(and(where, pending)).returning(),
        ([row]) => row,
      );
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
          .where(eq(pairingInvites.id, inviteId)),
      ),
    networkInvite: (organisationId, coordinator, keyId) =>
      Effect.map(
        tx
          .select()
          .from(pairingInvites)
          .where(
            and(
              eq(pairingInvites.organisationId, organisationId),
              eq(pairingInvites.headscaleCoordinator, coordinator),
              eq(pairingInvites.headscaleKeyId, keyId),
            ),
          ),
        ([row]) => row,
      ),
  };
}

export function inviteRouteStorePostgres(db: EffectPgDatabase): InviteRouteStore {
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
        .where(and(eq(pairingInvites.organisationId, organisationId), pending))
        .orderBy(desc(pairingInvites.createdAt), desc(pairingInvites.id)),
    snapshot: (work) => db.transaction((tx) => work(inviteRouteEditsPostgres(tx))),
    transaction: (work, organisationId) =>
      db.transaction((tx) =>
        Effect.andThen(lockOrganisation(tx, organisationId), work(inviteRouteEditsPostgres(tx))),
      ),
  };
}
