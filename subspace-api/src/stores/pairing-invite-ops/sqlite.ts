import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { allocateUsernameWith } from "../usernames/policy";
import { usernameEditsSqlite } from "../usernames/sqlite";
import type { PairingInviteEdits } from "./contract";
import { pairingInviteQueries, pendingInvite } from "./query";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];
const queries = pairingInviteQueries(sqlite);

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
            eq(sqlite.pairingInvites.organisationId, organisationId),
            eq(sqlite.pairingInvites.userId, userId),
            pendingInvite(sqlite.pairingInvites, now),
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
        .all<{ provider: string }>(queries.organisationProvider(canonical(organisationId)))
        .pipe(Effect.map(([row]) => row?.provider)),
    linkedAccount: (organisationId, userId, workosSignInDisabled) =>
      tx
        .all(
          queries.linkedAccount(canonical(organisationId), canonical(userId), workosSignInDisabled),
        )
        .pipe(Effect.map((rows) => rows.length > 0)),
    activeDevice: (organisationId, userId) =>
      tx
        .all(queries.activeDevice(canonical(organisationId), canonical(userId)))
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
