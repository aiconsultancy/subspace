import { and, asc, eq, ne, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import type { PrincipalIdentity } from "../../auth";
import type { Provider } from "../../config";
import { lockOrganisation } from "../../organisation-lock";
import { auditLogs, memberIdentities, organisations, users } from "../../schema";
import type { LinkProvider } from "../member-lookup/lookup";
import { findSignedInMemberPostgres } from "../member-lookup/postgres";
import {
  type BindingRow,
  providerBinding,
  providerOrganisationClaimWith,
  organisationMissing,
  unlinkedAudit,
} from "./contract";

type Db = EffectPgDatabase;

/**
 * Serialises, across organisations, every change to which Subspace organisation a provider
 * organisation's accounts sign in to: linking or unlinking an account, releasing the provider
 * organisation, and registering a person of it. Taken before any organisation's row lock, so that
 * it never waits while holding one.
 */
export const lockProviderOrganisation = (
  db: Db,
  identity: Pick<PrincipalIdentity, "provider" | "externalOrganisation">,
) =>
  db.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`subspace-provider-organisation:${identity.provider}:${identity.externalOrganisation}`}, 0))`,
  );

/**
 * Takes the provider organisation's lock, then reads its claim in the caller's transaction, so
 * that nothing it reports can change until the transaction ends.
 */
export const providerOrganisationClaimPostgres = (tx: Db, identity: PrincipalIdentity) =>
  Effect.gen(function* () {
    yield* lockProviderOrganisation(tx, identity);
    return yield* providerOrganisationClaimWith(identity, {
      signedIn: (member) => findSignedInMemberPostgres(tx, member),
      own: (account) =>
        Effect.gen(function* () {
          const [own] = yield* tx
            .select({
              id: organisations.id,
              hasMembers: sql<boolean>`exists (select 1 from ${users} where ${users.organisationId} = ${organisations.id})`,
            })
            .from(organisations)
            .where(
              and(
                eq(organisations.provider, account.provider),
                eq(organisations.externalId, account.externalOrganisation),
              ),
            );
          return own;
        }),
      link: (account) =>
        Effect.gen(function* () {
          const [link] = yield* tx
            .select()
            .from(memberIdentities)
            .where(
              and(
                eq(memberIdentities.provider, account.provider),
                eq(memberIdentities.externalOrganisation, account.externalOrganisation),
                eq(memberIdentities.subject, account.subject),
              ),
            );
          return link;
        }),
      boundTo: (account, ownId) =>
        Effect.gen(function* () {
          const [bound] = yield* tx
            .select({ organisationId: memberIdentities.organisationId })
            .from(memberIdentities)
            .where(
              and(
                eq(memberIdentities.provider, account.provider),
                eq(memberIdentities.externalOrganisation, account.externalOrganisation),
                ownId ? ne(memberIdentities.organisationId, ownId) : undefined,
              ),
            )
            .limit(1);
          return bound?.organisationId ?? null;
        }),
    });
  });

/** Every provider organisation with accounts linked in a Subspace organisation. */
export const providerOrganisationBindingsPostgres = (db: Db) =>
  Effect.gen(function* () {
    const rows: BindingRow[] = yield* db
      .select({
        organisationProvider: organisations.provider,
        organisationId: organisations.externalId,
        provider: memberIdentities.provider,
        externalOrganisation: memberIdentities.externalOrganisation,
        accounts: sql<number>`count(*)::int`,
      })
      .from(memberIdentities)
      .innerJoin(organisations, eq(organisations.id, memberIdentities.organisationId))
      .groupBy(
        organisations.provider,
        organisations.externalId,
        memberIdentities.provider,
        memberIdentities.externalOrganisation,
      )
      .orderBy(
        asc(organisations.provider),
        asc(organisations.externalId),
        asc(memberIdentities.provider),
        asc(memberIdentities.externalOrganisation),
      );
    return rows.map(providerBinding);
  });

/**
 * Releases a provider organisation from a Subspace organisation: unlinks every account of it
 * there, auditing each, in the transaction that unlinks it. Takes the provider organisation's lock
 * and then the Subspace organisation's, as linking does. Returns the unlinked accounts' member IDs.
 */
export const releaseProviderOrganisationPostgres = (
  db: Db,
  organisation: { provider: Provider; externalId: string },
  account: { provider: LinkProvider; externalOrganisation: string },
) =>
  db.transaction((tx) =>
    Effect.gen(function* () {
      yield* lockProviderOrganisation(tx, account);
      const [org] = yield* tx
        .select({ id: organisations.id })
        .from(organisations)
        .where(
          and(
            eq(organisations.provider, organisation.provider),
            eq(organisations.externalId, organisation.externalId),
          ),
        );
      if (!org) return yield* Effect.fail(organisationMissing(organisation));
      yield* lockOrganisation(tx, org.id);
      const unlinked = yield* tx
        .delete(memberIdentities)
        .where(
          and(
            eq(memberIdentities.organisationId, org.id),
            eq(memberIdentities.provider, account.provider),
            eq(memberIdentities.externalOrganisation, account.externalOrganisation),
          ),
        )
        .returning();
      if (unlinked.length)
        yield* tx.insert(auditLogs).values(unlinked.map((row) => unlinkedAudit(org.id, row)));
      return unlinked.map((row) => row.userId);
    }),
  );
