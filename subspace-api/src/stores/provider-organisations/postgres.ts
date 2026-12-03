import { and, eq, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import type { PrincipalIdentity } from "../../auth";
import type { Provider } from "../../config";
import { lockOrganisation } from "../../organisation-lock";
import { auditLogs, memberIdentities, organisations, users } from "../../schema";
import type { LinkProvider } from "../member-lookup/lookup";
import { findSignedInMemberPostgres } from "../member-lookup/postgres";
import { providerBindingQuery, providerClaimQueries } from "./queries";
import {
  type BindingRow,
  providerBinding,
  providerOrganisationClaimWith,
  organisationMissing,
  unlinkedAudit,
} from "./contract";

type Db = EffectPgDatabase;

const claim = providerClaimQueries({ organisations, memberIdentities, users });
const bindings = providerBindingQuery(
  { organisations, memberIdentities },
  sql<number>`count(*)::int`,
);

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
              hasMembers: claim.hasMembers<boolean>(),
            })
            .from(organisations)
            .where(claim.organisation(account.provider, account.externalOrganisation));
          return own;
        }),
      link: (account) =>
        Effect.gen(function* () {
          const [link] = yield* tx.select().from(memberIdentities).where(claim.link(account));
          return link;
        }),
      boundTo: (account, ownId) =>
        Effect.gen(function* () {
          const [bound] = yield* tx
            .select({ organisationId: memberIdentities.organisationId })
            .from(memberIdentities)
            .where(claim.tenant(account, ownId))
            .limit(1);
          return bound?.organisationId ?? null;
        }),
    });
  });

/** Every provider organisation with accounts linked in a Subspace organisation. */
export const providerOrganisationBindingsPostgres = (db: Db) =>
  Effect.gen(function* () {
    const rows: BindingRow[] = yield* db
      .select(bindings.fields)
      .from(memberIdentities)
      .innerJoin(organisations, bindings.join)
      .groupBy(...bindings.groupBy)
      .orderBy(...bindings.orderBy);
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
        .where(claim.organisation(organisation.provider, organisation.externalId));
      if (!org) return yield* Effect.fail(organisationMissing(organisation));
      yield* lockOrganisation(tx, org.id);
      const unlinked = yield* tx
        .delete(memberIdentities)
        .where(and(eq(memberIdentities.organisationId, org.id), claim.tenant(account)))
        .returning();
      if (unlinked.length)
        yield* tx.insert(auditLogs).values(unlinked.map((row) => unlinkedAudit(org.id, row)));
      return unlinked.map((row) => row.userId);
    }),
  );
