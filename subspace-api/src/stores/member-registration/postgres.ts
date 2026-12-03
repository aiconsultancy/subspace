import { and, eq, isNull, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { revokeIssuedInvites } from "../../identity";
import { lockOrganisation } from "../../organisation-lock";
import { auditLogs, organisations, users } from "../../schema";
import { findSignedInMemberPostgres } from "../member-lookup/postgres";
import { providerOrganisationClaimPostgres } from "../provider-organisations/postgres";
import { allocateUsernameWith } from "../usernames/policy";
import { usernameEditsPostgres } from "../usernames/postgres";
import type { MemberEdits, MemberRegistrationStore } from "./contract";

type Db = EffectPgDatabase;

/**
 * The PostgreSQL operations of a registration transaction. The claim takes the provider
 * organisation's advisory lock, and each write takes the organisation's row lock, as it always has.
 */
export function memberEditsPostgres(tx: Db): MemberEdits {
  return {
    claim: (identity) => providerOrganisationClaimPostgres(tx, identity),
    signedIn: (account) => findSignedInMemberPostgres(tx, account),
    lockOrganisation: (organisationId) => Effect.asVoid(lockOrganisation(tx, organisationId)),
    insertOrganisation: (account) =>
      Effect.asVoid(
        tx
          .insert(organisations)
          .values({ provider: account.provider, externalId: account.externalOrganisation })
          .onConflictDoNothing(),
      ),
    organisationForUpdate: (account) =>
      Effect.map(
        tx
          .select({ id: organisations.id })
          .from(organisations)
          .where(
            and(
              eq(organisations.provider, account.provider),
              eq(organisations.externalId, account.externalOrganisation),
            ),
          )
          .for("no key update"),
        ([org]) => org!.id,
      ),
    memberBySubject: (organisationId, subject) =>
      Effect.map(
        tx
          .select()
          .from(users)
          .where(and(eq(users.organisationId, organisationId), eq(users.subject, subject))),
        ([row]) => row,
      ),
    usernameOf: (memberId) =>
      Effect.map(
        tx.select({ username: users.username }).from(users).where(eq(users.id, memberId)),
        ([row]) => row?.username,
      ),
    allocateUsername: (organisationId, source, reserved) =>
      allocateUsernameWith(usernameEditsPostgres(tx), organisationId, source, reserved),
    insertRegistered: (values) =>
      Effect.map(
        tx
          .insert(users)
          .values(values)
          .onConflictDoNothing({ target: [users.organisationId, users.subject] })
          .returning(),
        ([row]) => row,
      ),
    insertMember: (values) =>
      Effect.map(tx.insert(users).values(values).returning(), ([row]) => row!),
    updateMember: (memberId, change) =>
      Effect.map(
        tx.update(users).set(change).where(eq(users.id, memberId)).returning(),
        ([row]) => row!,
      ),
    setTokenRole: (memberId, tokenRole) =>
      Effect.map(
        tx
          .update(users)
          .set({ tokenRole, updatedAt: sql`now()` })
          .where(
            and(
              eq(users.id, memberId),
              isNull(users.agentRank),
              sql`${users.tokenRole} is distinct from ${tokenRole}`,
            ),
          )
          .returning(),
        ([row]) => row,
      ),
    setUsername: (memberId, username) =>
      Effect.map(
        tx
          .update(users)
          .set({ username })
          .where(and(eq(users.id, memberId), isNull(users.username), isNull(users.agentRank)))
          .returning({ username: users.username }),
        (rows) => rows.length > 0,
      ),
    revokeIssuedInvites: (member) => revokeIssuedInvites(tx, member),
    audit: (row) => Effect.asVoid(tx.insert(auditLogs).values(row)),
  };
}

export function memberRegistrationPostgres(db: Db): MemberRegistrationStore {
  return {
    signedIn: (account) => findSignedInMemberPostgres(db, account),
    transaction: (work) => db.transaction((tx) => work(memberEditsPostgres(tx))),
  };
}
