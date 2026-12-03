import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import { lockOrganisation } from "../../organisation-lock";
import { organisations, pairingInvites, users } from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import { credentialEditsPostgres } from "../credential-management/postgres";
import { pairingInviteEditsPostgres } from "../pairing-invite-ops/postgres";
import type { RedemptionEdits, RedemptionStore } from "./contract";

type Db = (typeof Database)["Service"];

/**
 * The PostgreSQL operations of a redemption, run in the transaction its store opened under the
 * organisation's lock. The invite is locked `FOR UPDATE`, the person `FOR SHARE`.
 */
export function redemptionEditsPostgres(tx: Db): RedemptionEdits {
  return {
    lockInvite: (organisationId, inviteId) =>
      Effect.map(
        tx
          .select({
            invite: pairingInvites,
            expired: sql<boolean>`${pairingInvites.expiresAt} <= clock_timestamp()`,
          })
          .from(pairingInvites)
          .where(
            and(eq(pairingInvites.organisationId, organisationId), eq(pairingInvites.id, inviteId)),
          )
          .for("update"),
        ([row]) => row,
      ),
    member: (organisationId, userId) =>
      Effect.map(
        tx
          .select({ member: users, provider: organisations.provider })
          .from(users)
          .innerJoin(organisations, eq(organisations.id, users.organisationId))
          .where(and(eq(users.organisationId, organisationId), eq(users.id, userId)))
          .for("share", { of: users }),
        ([row]) => row,
      ),
    invites: pairingInviteEditsPostgres(tx),
    credentials: credentialEditsPostgres(tx),
    consume: (inviteId, redeemedAt) =>
      Effect.asVoid(
        tx.update(pairingInvites).set({ redeemedAt }).where(eq(pairingInvites.id, inviteId)),
      ),
    audit: (actor, fields) => Effect.asVoid(recordAuditPostgres(tx, actor, fields)),
  };
}

export function redemptionStorePostgres(db: Db): RedemptionStore {
  return {
    lookupInvite: (inviteId) =>
      Effect.map(
        db
          .select({
            invite: pairingInvites,
            expired: sql<boolean>`${pairingInvites.expiresAt} <= clock_timestamp()`,
          })
          .from(pairingInvites)
          .where(eq(pairingInvites.id, inviteId)),
        ([row]) => row,
      ),
    transaction: (organisationId, work) =>
      db.transaction((tx) =>
        Effect.andThen(lockOrganisation(tx, organisationId), work(redemptionEditsPostgres(tx))),
      ),
    spentConstraint: "agent_credentials_pairing_invite",
  };
}
