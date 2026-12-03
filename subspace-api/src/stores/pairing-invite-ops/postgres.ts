import { and, eq, gt, isNull, ne, sql } from "drizzle-orm";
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

type Db = (typeof Database)["Service"];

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
            isNull(pairingInvites.redeemedAt),
            isNull(pairingInvites.revokedAt),
            gt(pairingInvites.expiresAt, now),
          ),
        )
        .returning({ id: pairingInvites.id }),
    insertInvite: (values) =>
      Effect.map(tx.insert(pairingInvites).values(values).returning(), ([row]) => row!),
    organisationProvider: (organisationId) =>
      Effect.map(
        tx
          .select({ provider: organisations.provider })
          .from(organisations)
          .where(eq(organisations.id, organisationId)),
        ([row]) => row?.provider,
      ),
    linkedAccount: (organisationId, userId, workosSignInDisabled) =>
      Effect.map(
        tx
          .select({ id: memberIdentities.id })
          .from(memberIdentities)
          .where(
            and(
              eq(memberIdentities.organisationId, organisationId),
              eq(memberIdentities.userId, userId),
              workosSignInDisabled ? ne(memberIdentities.provider, "workos") : undefined,
            ),
          )
          .limit(1),
        (rows) => rows.length > 0,
      ),
    activeDevice: (organisationId, userId) =>
      Effect.map(
        tx
          .select({ id: agentCredentials.id })
          .from(agentCredentials)
          .where(
            and(
              eq(agentCredentials.organisationId, organisationId),
              eq(agentCredentials.userId, userId),
              isNull(agentCredentials.revokedAt),
            ),
          )
          .limit(1),
        (rows) => rows.length > 0,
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
