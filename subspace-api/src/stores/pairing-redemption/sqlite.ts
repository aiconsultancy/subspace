import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { recordAuditSqlite } from "../audit/sqlite";
import { credentialEditsSqlite } from "../credential-management/sqlite";
import { pairingInviteEditsSqlite } from "../pairing-invite-ops/sqlite";
import type { RedemptionEdits, RedemptionStore } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

const expired =
  sql<boolean>`${sqlite.pairingInvites.expiresAt} <= ${sqlite.epochMilliseconds}`.mapWith(Boolean);

/**
 * The SQLite operations of a redemption, in the caller's `BEGIN IMMEDIATE` transaction. That
 * transaction holds the database's write lock for its whole length, so none of these takes a lock
 * of its own, and the person is not read `FOR SHARE`. Expiry is judged by the database's clock,
 * read in the same transaction.
 */
export function redemptionEditsSqlite(tx: SqliteTransaction): RedemptionEdits {
  return {
    lockInvite: (organisationId, inviteId) =>
      tx
        .select({ invite: sqlite.pairingInvites, expired })
        .from(sqlite.pairingInvites)
        .where(
          and(
            eq(sqlite.pairingInvites.organisationId, canonical(organisationId)),
            eq(sqlite.pairingInvites.id, canonical(inviteId)),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    member: (organisationId, userId) =>
      tx
        .select({ member: sqlite.users, provider: sqlite.organisations.provider })
        .from(sqlite.users)
        .innerJoin(sqlite.organisations, eq(sqlite.organisations.id, sqlite.users.organisationId))
        .where(
          and(
            eq(sqlite.users.organisationId, canonical(organisationId)),
            eq(sqlite.users.id, canonical(userId)),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    invites: pairingInviteEditsSqlite(tx),
    credentials: credentialEditsSqlite(tx),
    consume: (inviteId, redeemedAt) =>
      tx
        .update(sqlite.pairingInvites)
        .set({ redeemedAt })
        .where(eq(sqlite.pairingInvites.id, canonical(inviteId)))
        .pipe(Effect.asVoid),
    audit: (actor, fields) => Effect.asVoid(recordAuditSqlite(tx, actor, fields)),
  };
}

export function redemptionStoreSqlite(db: SqliteDatabase): RedemptionStore {
  return {
    lookupInvite: (inviteId) =>
      db
        .select({ invite: sqlite.pairingInvites, expired })
        .from(sqlite.pairingInvites)
        .where(eq(sqlite.pairingInvites.id, canonical(inviteId)))
        .pipe(Effect.map(([row]) => row)),
    transaction: (_organisationId, work) => db.transaction((tx) => work(redemptionEditsSqlite(tx))),
    spentConstraint: "agent_credentials.pairing_invite_id",
  };
}
