import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { hasConstraint } from "../../fleets";
import { confirmCallerWith } from "../../people";
import { recordAuditSqlite } from "../audit/sqlite";
import { callerRecheckSqlite, peopleLookupSqlite } from "../people/sqlite";
import { providerOrganisationClaimSqlite } from "../provider-organisations/sqlite";
import type { LinkedIdentityStore, LinkEdits, LinkInsert, LinkReads } from "./contract";
import { identityLinkQueries } from "./query";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite names a table's UNIQUE constraints by their columns, as the driver reports them.
const accountConstraint =
  "member_identities.provider, member_identities.external_organisation, member_identities.subject";
const providerConstraint =
  "member_identities.organisation_id, member_identities.user_id, member_identities.provider";

const query = identityLinkQueries(sqlite.memberIdentities);

export function linkReadsSqlite(db: Pick<SqliteDatabase, "select">): LinkReads {
  return {
    people: peopleLookupSqlite(db),
    linksOf: (organisationId, memberId) =>
      db
        .select()
        .from(sqlite.memberIdentities)
        .where(query.forMember(organisationId, memberId))
        .orderBy(...query.order),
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
        .select(query.target)
        .from(sqlite.memberIdentities)
        .where(query.byId(organisationId, identityId))
        .pipe(Effect.map(([row]) => row)),
    remove: (organisationId, memberId, identityId) =>
      tx
        .delete(sqlite.memberIdentities)
        .where(query.owned(organisationId, memberId, identityId))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    insert: (values) =>
      tx
        .insert(sqlite.memberIdentities)
        .values(values)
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
