import { and, eq, gt, isNull, ne } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { allocateUsernameWith } from "../usernames/policy";
import { usernameEditsSqlite } from "../usernames/sqlite";
import type { PairingInviteEdits } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/**
 * The SQLite operations of a pairing invite transaction, in the caller's `BEGIN IMMEDIATE`
 * transaction. That transaction holds the database's write lock for its whole length, so none of
 * these takes a lock of its own, and the issuer is not read `FOR SHARE`. The clock is the
 * database's own, read in the same transaction, and none opens a transaction.
 */
export function pairingInviteEditsSqlite(tx: SqliteTransaction): PairingInviteEdits {
  return {
    now: (organisationId) =>
      Effect.map(
        tx
          .select({ now: sqlite.epochMilliseconds.mapWith(sqlite.pairingInvites.expiresAt) })
          .from(sqlite.organisations)
          .where(eq(sqlite.organisations.id, canonical(organisationId))),
        ([row]) => row!.now,
      ),
    allocateUsername: (organisationId, source, reserved) =>
      allocateUsernameWith(usernameEditsSqlite(tx), canonical(organisationId), source, reserved),
    insertMember: (values) =>
      tx
        .insert(sqlite.users)
        .values({
          ...values,
          id: canonical(values.id),
          organisationId: canonical(values.organisationId),
        })
        .returning()
        .pipe(Effect.map(([row]) => row!)),
    revokePending: (organisationId, userId, now) =>
      tx
        .update(sqlite.pairingInvites)
        .set({ revokedAt: now })
        .where(
          and(
            eq(sqlite.pairingInvites.organisationId, canonical(organisationId)),
            eq(sqlite.pairingInvites.userId, canonical(userId)),
            isNull(sqlite.pairingInvites.redeemedAt),
            isNull(sqlite.pairingInvites.revokedAt),
            gt(sqlite.pairingInvites.expiresAt, now),
          ),
        )
        .returning({ id: sqlite.pairingInvites.id }),
    insertInvite: (values) =>
      tx
        .insert(sqlite.pairingInvites)
        .values({
          ...values,
          id: canonical(values.id),
          organisationId: canonical(values.organisationId),
          userId: canonical(values.userId),
          createdById: values.createdById && canonical(values.createdById),
          createdByCredentialId:
            values.createdByCredentialId && canonical(values.createdByCredentialId),
        })
        .returning()
        .pipe(Effect.map(([row]) => row!)),
    organisationProvider: (organisationId) =>
      tx
        .select({ provider: sqlite.organisations.provider })
        .from(sqlite.organisations)
        .where(eq(sqlite.organisations.id, canonical(organisationId)))
        .pipe(Effect.map(([row]) => row?.provider)),
    linkedAccount: (organisationId, userId, workosSignInDisabled) =>
      tx
        .select({ id: sqlite.memberIdentities.id })
        .from(sqlite.memberIdentities)
        .where(
          and(
            eq(sqlite.memberIdentities.organisationId, canonical(organisationId)),
            eq(sqlite.memberIdentities.userId, canonical(userId)),
            workosSignInDisabled ? ne(sqlite.memberIdentities.provider, "workos") : undefined,
          ),
        )
        .limit(1)
        .pipe(Effect.map((rows) => rows.length > 0)),
    activeDevice: (organisationId, userId) =>
      tx
        .select({ id: sqlite.agentCredentials.id })
        .from(sqlite.agentCredentials)
        .where(
          and(
            eq(sqlite.agentCredentials.organisationId, canonical(organisationId)),
            eq(sqlite.agentCredentials.userId, canonical(userId)),
            isNull(sqlite.agentCredentials.revokedAt),
          ),
        )
        .limit(1)
        .pipe(Effect.map((rows) => rows.length > 0)),
    issuingDevice: (organisationId, credentialId) =>
      tx
        .select({ revokedAt: sqlite.agentCredentials.revokedAt })
        .from(sqlite.agentCredentials)
        .where(
          and(
            eq(sqlite.agentCredentials.organisationId, canonical(organisationId)),
            eq(sqlite.agentCredentials.id, canonical(credentialId)),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    issuer: (organisationId, userId) =>
      tx
        .select()
        .from(sqlite.users)
        .where(
          and(
            eq(sqlite.users.organisationId, canonical(organisationId)),
            eq(sqlite.users.id, canonical(userId)),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
  };
}
