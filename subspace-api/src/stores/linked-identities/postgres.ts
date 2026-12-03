import { Effect } from "effect";
import type { Database } from "../../db";
import { hasConstraint } from "../../fleets";
import { confirmCallerWith } from "../../people";
import { lockOrganisation } from "../../organisation-lock";
import { memberIdentities } from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import { callerRecheckPostgres, peopleLookupPostgres } from "../people/postgres";
import {
  lockProviderOrganisation,
  providerOrganisationClaimPostgres,
} from "../provider-organisations/postgres";
import type { LinkedIdentityStore, LinkEdits, LinkInsert, LinkReads } from "./contract";
import { identityLinkQueries } from "./query";

type Db = (typeof Database)["Service"];

const query = identityLinkQueries(memberIdentities);

export function linkReadsPostgres(db: Db): LinkReads {
  return {
    people: peopleLookupPostgres(db),
    linksOf: (organisationId, memberId) =>
      db
        .select()
        .from(memberIdentities)
        .where(query.forMember(organisationId, memberId))
        .orderBy(...query.order),
  };
}

/** The PostgreSQL link operations, in the transaction a caller opened and its locks. */
export function linkEditsPostgres(tx: Db): LinkEdits {
  return {
    ...linkReadsPostgres(tx),
    claim: (identity) => providerOrganisationClaimPostgres(tx, identity),
    lockProvider: (target) => Effect.asVoid(lockProviderOrganisation(tx, target)),
    lockOrganisation: (organisationId) => Effect.asVoid(lockOrganisation(tx, organisationId)),
    confirm: (caller) => confirmCallerWith(callerRecheckPostgres(tx), caller),
    target: (organisationId, identityId) =>
      tx
        .select(query.target)
        .from(memberIdentities)
        .where(query.byId(organisationId, identityId))
        .pipe(Effect.map(([row]) => row)),
    remove: (organisationId, memberId, identityId) =>
      tx
        .delete(memberIdentities)
        .where(query.owned(organisationId, memberId, identityId))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    insert: (values) =>
      tx
        .insert(memberIdentities)
        .values(values)
        .returning()
        .pipe(
          Effect.map(([row]): LinkInsert => ({ linked: row! })),
          Effect.catchIf(
            (error) => hasConstraint(error, "member_identities_one_per_provider"),
            () => Effect.succeed<LinkInsert>({ conflict: "provider" }),
          ),
          Effect.catchIf(
            (error) => hasConstraint(error, "member_identities_account"),
            () => Effect.succeed<LinkInsert>({ conflict: "account" }),
          ),
        ),
    audit: (actor, fields) => Effect.asVoid(recordAuditPostgres(tx, actor, fields)),
  };
}

export function postgresLinkedIdentityStore(db: Db): LinkedIdentityStore {
  return {
    ...linkReadsPostgres(db),
    transaction: (work) => db.transaction((tx) => work(linkEditsPostgres(tx))),
  };
}
