import { and, eq, gt, isNull, ne, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { accessColumnsChanged } from "../agent-catalogue/sqlite";
import { type IssueActivityPublisher, publishAccessChangedSqlite } from "../issue-activity/sqlite";
import { findSignedInMemberSqlite } from "../member-lookup/sqlite";
import { providerOrganisationClaimSqlite } from "../provider-organisations/sqlite";
import { allocateUsernameWith } from "../usernames/policy";
import { usernameEditsSqlite } from "../usernames/sqlite";
import type { MemberEdits, MemberRegistrationStore } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUID text, and the account's own IDs come from its rows.
const canonical = (id: string) => id.toLowerCase();

/**
 * The SQLite operations of a registration transaction. Its `BEGIN IMMEDIATE` holds the write lock
 * that PostgreSQL's advisory and organisation row locks serialise, so no lock is taken here. A
 * change to an access column publishes through `accessChanged` after the transaction commits.
 */
export function memberEditsSqlite(
  tx: SqliteTransaction,
  accessChanged: (organisationId: string) => Effect.Effect<void>,
): MemberEdits {
  return {
    claim: (identity) => providerOrganisationClaimSqlite(tx, identity),
    signedIn: (account) => findSignedInMemberSqlite(tx, account),
    lockOrganisation: () => Effect.void,
    insertOrganisation: (account) =>
      Effect.asVoid(
        tx
          .insert(sqlite.organisations)
          .values({ provider: account.provider, externalId: account.externalOrganisation })
          .onConflictDoNothing(),
      ),
    organisationForUpdate: (account) =>
      tx
        .select({ id: sqlite.organisations.id })
        .from(sqlite.organisations)
        .where(
          and(
            eq(sqlite.organisations.provider, account.provider),
            eq(sqlite.organisations.externalId, account.externalOrganisation),
          ),
        )
        .pipe(Effect.map(([org]) => org!.id)),
    memberBySubject: (organisationId, subject) =>
      tx
        .select()
        .from(sqlite.users)
        .where(
          and(
            eq(sqlite.users.organisationId, canonical(organisationId)),
            eq(sqlite.users.subject, subject),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    usernameOf: (memberId) =>
      tx
        .select({ username: sqlite.users.username })
        .from(sqlite.users)
        .where(eq(sqlite.users.id, canonical(memberId)))
        .pipe(Effect.map(([row]) => row?.username)),
    allocateUsername: (organisationId, source, reserved) =>
      allocateUsernameWith(usernameEditsSqlite(tx), canonical(organisationId), source, reserved),
    insertRegistered: (values) =>
      tx
        .insert(sqlite.users)
        .values(values)
        .onConflictDoNothing({ target: [sqlite.users.organisationId, sqlite.users.subject] })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    insertMember: (values) =>
      tx
        .insert(sqlite.users)
        .values(values)
        .returning()
        .pipe(Effect.map(([row]) => row!)),
    updateMember: (memberId, change) =>
      Effect.gen(function* () {
        const [before] = yield* tx
          .select()
          .from(sqlite.users)
          .where(eq(sqlite.users.id, canonical(memberId)));
        const [row] = yield* tx
          .update(sqlite.users)
          .set(change)
          .where(eq(sqlite.users.id, canonical(memberId)))
          .returning();
        if (row && accessColumnsChanged(before!, row)) yield* accessChanged(row.organisationId);
        return row!;
      }),
    setTokenRole: (memberId, tokenRole) =>
      tx
        .update(sqlite.users)
        .set({ tokenRole, updatedAt: sqlite.epochMilliseconds })
        .where(
          and(
            eq(sqlite.users.id, canonical(memberId)),
            isNull(sqlite.users.agentRank),
            sql`${sqlite.users.tokenRole} is not ${tokenRole}`,
          ),
        )
        .returning()
        .pipe(
          Effect.map(([row]) => row),
          Effect.tap((row) => (row ? accessChanged(row.organisationId) : Effect.void)),
        ),
    setUsername: (memberId, username) =>
      tx
        .update(sqlite.users)
        .set({ username })
        .where(
          and(
            eq(sqlite.users.id, canonical(memberId)),
            isNull(sqlite.users.username),
            isNull(sqlite.users.agentRank),
          ),
        )
        .returning({ id: sqlite.users.id })
        .pipe(Effect.map((rows) => rows.length > 0)),
    // The same predicates as PostgreSQL's `revokeIssuedInvites`: the member's organisation, the
    // invites they issued, not for their own device, pending and not yet expired.
    revokeIssuedInvites: (member) => {
      const now = new Date();
      return tx
        .update(sqlite.pairingInvites)
        .set({ revokedAt: now })
        .where(
          and(
            eq(sqlite.pairingInvites.organisationId, canonical(member.organisationId)),
            eq(sqlite.pairingInvites.createdById, canonical(member.id)),
            ne(sqlite.pairingInvites.userId, canonical(member.id)),
            isNull(sqlite.pairingInvites.redeemedAt),
            isNull(sqlite.pairingInvites.revokedAt),
            gt(sqlite.pairingInvites.expiresAt, now),
          ),
        )
        .returning({ id: sqlite.pairingInvites.id, userId: sqlite.pairingInvites.userId });
    },
    audit: (row) => Effect.asVoid(tx.insert(sqlite.auditLogs).values(row)),
  };
}

export function memberRegistrationSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
): MemberRegistrationStore {
  const accessChanged = (organisationId: string) =>
    publishAccessChangedSqlite(db, publish, organisationId);
  return {
    signedIn: (account) => findSignedInMemberSqlite(db, account),
    transaction: (work) => db.transaction((tx) => work(memberEditsSqlite(tx, accessChanged))),
  };
}
