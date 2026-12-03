import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { PrincipalIdentity } from "../../auth";
import type { Provider } from "../../config";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { LinkProvider } from "../member-lookup/lookup";
import { findSignedInMemberSqlite } from "../member-lookup/sqlite";
import { providerBindingQuery, providerClaimQueries } from "./queries";
import {
  type BindingRow,
  organisationMissing,
  providerBinding,
  providerOrganisationClaimWith,
  unlinkedAudit,
} from "./contract";

type SqliteReader = Pick<SqliteDatabase, "select">;
type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

const claim = providerClaimQueries(sqlite);
const bindings = providerBindingQuery(sqlite, sql<number>`count(*)`);

/**
 * Reads the claim in the caller's write transaction. Its `BEGIN IMMEDIATE` holds the database's
 * write lock, which serialises it with every other claim and release, so there is no advisory or
 * organisation lock to take.
 */
export function providerOrganisationClaimSqlite(
  tx: SqliteTransaction,
  identity: PrincipalIdentity,
) {
  return providerOrganisationClaimWith(identity, {
    signedIn: (member) => findSignedInMemberSqlite(tx, member),
    own: (account) =>
      Effect.gen(function* () {
        const [own] = yield* tx
          .select({
            id: sqlite.organisations.id,
            hasMembers: claim.hasMembers<number>(),
          })
          .from(sqlite.organisations)
          .where(claim.organisation(account.provider, account.externalOrganisation));
        return own ? { id: own.id, hasMembers: Boolean(own.hasMembers) } : undefined;
      }),
    link: (account) =>
      Effect.gen(function* () {
        const [link] = yield* tx.select().from(sqlite.memberIdentities).where(claim.link(account));
        return link;
      }),
    boundTo: (account, ownId) =>
      Effect.gen(function* () {
        const [bound] = yield* tx
          .select({ organisationId: sqlite.memberIdentities.organisationId })
          .from(sqlite.memberIdentities)
          .where(claim.tenant(account, ownId))
          .limit(1);
        return bound?.organisationId ?? null;
      }),
  });
}

/** Every provider organisation with accounts linked in a Subspace organisation. */
export const providerOrganisationBindingsSqlite = (db: SqliteReader) =>
  Effect.gen(function* () {
    const rows: BindingRow[] = yield* db
      .select(bindings.fields)
      .from(sqlite.memberIdentities)
      .innerJoin(sqlite.organisations, bindings.join)
      .groupBy(...bindings.groupBy)
      .orderBy(...bindings.orderBy);
    return rows.map(providerBinding);
  });

/**
 * Releases a provider organisation from a Subspace organisation, as the PostgreSQL store does: the
 * unlinking and its audit records commit together, or neither does. It runs on `db`'s own write
 * transaction, so a caller passes the handle it holds and no second connection is opened.
 */
export const releaseProviderOrganisationSqlite = (
  db: SqliteDatabase,
  organisation: { provider: Provider; externalId: string },
  account: { provider: LinkProvider; externalOrganisation: string },
) =>
  db.transaction((tx) =>
    Effect.gen(function* () {
      const [org] = yield* tx
        .select({ id: sqlite.organisations.id })
        .from(sqlite.organisations)
        .where(claim.organisation(organisation.provider, organisation.externalId));
      if (!org) return yield* Effect.fail(organisationMissing(organisation));
      const unlinked = yield* tx
        .delete(sqlite.memberIdentities)
        .where(and(eq(sqlite.memberIdentities.organisationId, org.id), claim.tenant(account)))
        .returning();
      if (unlinked.length)
        yield* tx
          .insert(sqlite.auditLogs)
          .values(unlinked.map((row) => unlinkedAudit(org.id, row)));
      return unlinked.map((row) => row.userId);
    }),
  );
