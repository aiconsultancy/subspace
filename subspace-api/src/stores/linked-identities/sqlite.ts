import { and, asc, eq } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { hasConstraint } from "../../fleets";
import { confirmCallerWith } from "../../people";
import { recordAuditSqlite } from "../audit/sqlite";
import { callerRecheckSqlite, peopleLookupSqlite } from "../people/sqlite";
import { providerOrganisationClaimSqlite } from "../provider-organisations/sqlite";
import type { LinkedIdentityStore, LinkEdits, LinkInsert, LinkReads } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite names a table's UNIQUE constraints by their columns, as the driver reports them.
const accountConstraint =
  "member_identities.provider, member_identities.external_organisation, member_identities.subject";
const providerConstraint =
  "member_identities.organisation_id, member_identities.user_id, member_identities.provider";

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

export function linkReadsSqlite(db: Pick<SqliteDatabase, "select">): LinkReads {
  return {
    people: peopleLookupSqlite(db),
    linksOf: (organisationId, memberId) =>
      db
        .select()
        .from(sqlite.memberIdentities)
        .where(
          and(
            eq(sqlite.memberIdentities.organisationId, canonical(organisationId)),
            eq(sqlite.memberIdentities.userId, canonical(memberId)),
          ),
        )
        .orderBy(asc(sqlite.memberIdentities.provider), asc(sqlite.memberIdentities.id)),
  };
}

/**
 * The SQLite link operations, in the caller's `BEGIN IMMEDIATE` transaction. That transaction holds
 * the database's write lock for its whole length, which serialises the claim, the caller's recheck
 * and the write with every other change, so it takes no lock of its own.
 */
export function linkEditsSqlite(tx: SqliteTransaction): LinkEdits {
  return {
    ...linkReadsSqlite(tx),
    claim: (identity) => providerOrganisationClaimSqlite(tx, identity),
    lockProvider: () => Effect.void,
    lockOrganisation: () => Effect.void,
    confirm: (caller) => confirmCallerWith(callerRecheckSqlite(tx), caller),
    target: (organisationId, identityId) =>
      tx
        .select({
          provider: sqlite.memberIdentities.provider,
          externalOrganisation: sqlite.memberIdentities.externalOrganisation,
        })
        .from(sqlite.memberIdentities)
        .where(
          and(
            eq(sqlite.memberIdentities.organisationId, canonical(organisationId)),
            eq(sqlite.memberIdentities.id, canonical(identityId)),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    remove: (organisationId, memberId, identityId) =>
      tx
        .delete(sqlite.memberIdentities)
        .where(
          and(
            eq(sqlite.memberIdentities.organisationId, canonical(organisationId)),
            eq(sqlite.memberIdentities.userId, canonical(memberId)),
            eq(sqlite.memberIdentities.id, canonical(identityId)),
          ),
        )
        .returning()
        .pipe(Effect.map(([row]) => row)),
    insert: (values) =>
      tx
        .insert(sqlite.memberIdentities)
        .values({
          ...values,
          organisationId: canonical(values.organisationId),
          userId: canonical(values.userId),
        })
        .returning()
        .pipe(
          Effect.map(([row]): LinkInsert => ({ linked: row! })),
          Effect.catchIf(
            (error) => hasConstraint(error, providerConstraint),
            () => Effect.succeed<LinkInsert>({ conflict: "provider" }),
          ),
          Effect.catchIf(
            (error) => hasConstraint(error, accountConstraint),
            () => Effect.succeed<LinkInsert>({ conflict: "account" }),
          ),
        ),
    audit: (actor, fields) => Effect.asVoid(recordAuditSqlite(tx, actor, fields)),
  };
}

export function sqliteLinkedIdentityStore(db: SqliteDatabase): LinkedIdentityStore {
  return {
    ...linkReadsSqlite(db),
    transaction: (work) => db.transaction((tx) => work(linkEditsSqlite(tx))),
  };
}
