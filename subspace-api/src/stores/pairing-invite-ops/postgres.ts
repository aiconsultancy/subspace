import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import {
  agentCredentials,
  memberIdentities,
  organisations,
  pairingInvites,
  users,
} from "../../schema";
import { allocateUsernameWith } from "../usernames/policy";
import { usernameEditsPostgres } from "../usernames/postgres";
import type { PairingInviteEdits } from "./contract";
import { pairingInviteQueries, pendingInvite } from "./query";

type Db = (typeof Database)["Service"];
const queries = pairingInviteQueries({ organisations, memberIdentities, agentCredentials });

/**
 * The PostgreSQL operations of a pairing invite transaction, run in the caller's transaction. The
 * caller's organisation lock serialises them; the issuer is read `FOR SHARE`, as redemption always
 * has.
 */
export function pairingInviteEditsPostgres(tx: Db): PairingInviteEdits {
  return {
    now: (organisationId) =>
      Effect.map(
        tx
          .select({ now: sql`clock_timestamp()`.mapWith(pairingInvites.expiresAt) })
          .from(organisations)
          .where(eq(organisations.id, organisationId)),
        (rows) => (rows as [{ now: Date }])[0].now,
      ),
    allocateUsername: (organisationId, source, reserved) =>
      allocateUsernameWith(usernameEditsPostgres(tx), organisationId, source, reserved),
    insertMember: (values) =>
      Effect.map(tx.insert(users).values(values).returning(), ([row]) => row!),
    revokePending: (organisationId, userId, now) =>
      tx
        .update(pairingInvites)
        .set({ revokedAt: now })
        .where(
          and(
            eq(pairingInvites.organisationId, organisationId),
            eq(pairingInvites.userId, userId),
            pendingInvite(pairingInvites, now),
          ),
        )
        .returning({ id: pairingInvites.id }),
    insertInvite: (values) =>
      Effect.map(tx.insert(pairingInvites).values(values).returning(), ([row]) => row!),
    organisationProvider: (organisationId) =>
      Effect.map(
        tx.execute<{ provider: string }>(queries.organisationProvider(organisationId)),
        ({ rows }) => rows[0]?.provider,
      ),
    linkedAccount: (organisationId, userId, workosSignInDisabled) =>
      Effect.map(
        tx.execute(queries.linkedAccount(organisationId, userId, workosSignInDisabled)),
        ({ rows }) => rows.length > 0,
      ),
    activeDevice: (organisationId, userId) =>
      Effect.map(
        tx.execute(queries.activeDevice(organisationId, userId)),
        ({ rows }) => rows.length > 0,
      ),
    issuingDevice: (organisationId, credentialId) =>
      Effect.map(
        tx
          .select({ revokedAt: agentCredentials.revokedAt })
          .from(agentCredentials)
          .where(
            and(
              eq(agentCredentials.organisationId, organisationId),
              eq(agentCredentials.id, credentialId),
            ),
          ),
        ([row]) => row,
      ),
    issuer: (organisationId, userId) =>
      Effect.map(
        tx
          .select()
          .from(users)
          .where(and(eq(users.organisationId, organisationId), eq(users.id, userId)))
          .for("share"),
        ([row]) => row,
      ),
  };
}
