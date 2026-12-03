import { type PrincipalIdentity } from "./auth";
import { type Provider } from "./config";
import { type Database } from "./db";
import { onBackend } from "./db/selected";
import { type LinkProvider } from "./identity";
import {
  providerOrganisationBindingsPostgres,
  providerOrganisationClaimPostgres,
  releaseProviderOrganisationPostgres,
} from "./stores/provider-organisations/postgres";
import {
  providerOrganisationBindingsSqlite,
  releaseProviderOrganisationSqlite,
} from "./stores/provider-organisations/sqlite";

/**
 * Which Subspace organisation a provider organisation's accounts sign in to. They sign in to the
 * provider organisation's own, or are linked into one other: linking the first account into an
 * organisation other than its own binds the provider organisation to it (see
 * `linked-identities.ts`), and its unknown people are then registered nowhere, which would split
 * them in two. Registration, the membership command and linking all read that with
 * `providerOrganisationClaim`; only unlinking every account there releases it, by its members or
 * by the host's operator with the provider bindings command (`scripts/provider-bindings.ts`).
 */

export {
  ReleaseRefused,
  type ProviderBinding,
  type ProviderOrganisationClaim,
} from "./stores/provider-organisations/contract";

/**
 * Takes the provider organisation's lock, then reads its claim (see `ProviderOrganisationClaim`)
 * in the caller's PostgreSQL transaction, so that nothing it reports can change until it ends.
 * SQLite reads the claim in its own write transaction (`providerOrganisationClaimSqlite`).
 */
export const providerOrganisationClaim = (
  tx: (typeof Database)["Service"],
  identity: PrincipalIdentity,
) => providerOrganisationClaimPostgres(tx, identity);

/** Every provider organisation with accounts linked in a Subspace organisation. */
export const providerOrganisationBindings = onBackend({
  postgres: (db) => providerOrganisationBindingsPostgres(db),
  sqlite: ({ db }) => providerOrganisationBindingsSqlite(db),
});

/**
 * Releases a provider organisation from a Subspace organisation: unlinks every account of it
 * there, auditing each, so that its accounts sign in to nothing there and its unknown people are
 * registered in its own organisation again. Takes the provider organisation's lock and then the
 * Subspace organisation's, as linking does. Returns the unlinked accounts' member IDs.
 */
export const releaseProviderOrganisation = (
  organisation: { provider: Provider; externalId: string },
  account: { provider: LinkProvider; externalOrganisation: string },
) =>
  onBackend({
    postgres: (db) => releaseProviderOrganisationPostgres(db, organisation, account),
    sqlite: ({ db }) => releaseProviderOrganisationSqlite(db, organisation, account),
  });
