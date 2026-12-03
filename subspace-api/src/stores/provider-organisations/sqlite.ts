import { and, asc, eq, ne, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { PrincipalIdentity } from "../../auth";
import type { Provider } from "../../config";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { LinkProvider } from "../member-lookup/lookup";
import { findSignedInMemberSqlite } from "../member-lookup/sqlite";
import {
  type BindingRow,
  organisationMissing,
  providerBinding,
  providerOrganisationClaimWith,
  unlinkedAudit,
} from "./contract";

type SqliteReader = Pick<SqliteDatabase, "select">;
type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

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
            hasMembers: sql<number>`exists (select 1 from ${sqlite.users} where ${sqlite.users.organisationId} = ${sqlite.organisations.id})`,
          })
          .from(sqlite.organisations)
          .where(
            and(
              eq(sqlite.organisations.provider, account.provider),
              eq(sqlite.organisations.externalId, account.externalOrganisation),
            ),
          );
        return own ? { id: own.id, hasMembers: Boolean(own.hasMembers) } : undefined;
      }),
    link: (account) =>
      Effect.gen(function* () {
        const [link] = yield* tx
          .select()
          .from(sqlite.memberIdentities)
          .where(
            and(
              eq(sqlite.memberIdentities.provider, account.provider),
              eq(sqlite.memberIdentities.externalOrganisation, account.externalOrganisation),
              eq(sqlite.memberIdentities.subject, account.subject),
            ),
          );
        return link;
      }),
    boundTo: (account, ownId) =>
      Effect.gen(function* () {
        const [bound] = yield* tx
          .select({ organisationId: sqlite.memberIdentities.organisationId })
          .from(sqlite.memberIdentities)
          .where(
            and(
              eq(sqlite.memberIdentities.provider, account.provider),
              eq(sqlite.memberIdentities.externalOrganisation, account.externalOrganisation),
              ownId ? ne(sqlite.memberIdentities.organisationId, ownId) : undefined,
            ),
          )
          .limit(1);
        return bound?.organisationId ?? null;
      }),
  });
}

/** Every provider organisation with accounts linked in a Subspace organisation. */
export const providerOrganisationBindingsSqlite = (db: SqliteReader) =>
  Effect.gen(function* () {
    const rows: BindingRow[] = yield* db
      .select({
        organisationProvider: sqlite.organisations.provider,
        organisationId: sqlite.organisations.externalId,
        provider: sqlite.memberIdentities.provider,
        externalOrganisation: sqlite.memberIdentities.externalOrganisation,
        accounts: sql<number>`count(*)`,
      })
      .from(sqlite.memberIdentities)
      .innerJoin(
        sqlite.organisations,
        eq(sqlite.organisations.id, sqlite.memberIdentities.organisationId),
      )
      .groupBy(
        sqlite.organisations.provider,
        sqlite.organisations.externalId,
        sqlite.memberIdentities.provider,
        sqlite.memberIdentities.externalOrganisation,
      )
      .orderBy(
        asc(sqlite.organisations.provider),
        asc(sqlite.organisations.externalId),
        asc(sqlite.memberIdentities.provider),
        asc(sqlite.memberIdentities.externalOrganisation),
      );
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
        .where(
          and(
            eq(sqlite.organisations.provider, organisation.provider),
            eq(sqlite.organisations.externalId, organisation.externalId),
          ),
        );
      if (!org) return yield* Effect.fail(organisationMissing(organisation));
      const unlinked = yield* tx
        .delete(sqlite.memberIdentities)
        .where(
          and(
            eq(sqlite.memberIdentities.organisationId, org.id),
            eq(sqlite.memberIdentities.provider, account.provider),
            eq(sqlite.memberIdentities.externalOrganisation, account.externalOrganisation),
          ),
        )
        .returning();
      if (unlinked.length)
        yield* tx
          .insert(sqlite.auditLogs)
          .values(unlinked.map((row) => unlinkedAudit(org.id, row)));
      return unlinked.map((row) => row.userId);
    }),
  );
