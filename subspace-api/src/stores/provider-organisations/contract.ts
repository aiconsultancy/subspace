import { Effect } from "effect";
import type { PrincipalIdentity } from "../../auth";
import type { Provider } from "../../config";
import type { Member } from "../../identity";
import type { memberIdentities } from "../../schema";
import {
  isLinkProvider,
  type LinkableAccount,
  type LinkProvider,
  type SignedInMember,
} from "../member-lookup/lookup";

/**
 * The backends share the claim policy, the binding and audit mapping and the refusal. The
 * PostgreSQL store takes the claim on the caller's transaction after the provider organisation's
 * advisory lock. The SQLite store takes it on the caller's `BEGIN IMMEDIATE` write transaction.
 * Release starts its own write transaction on the database it is given, so it never opens a
 * second connection.
 */

/** A provider account's link, as the PostgreSQL schema row names it. */
export type MemberIdentityRow = typeof memberIdentities.$inferSelect;

/** Where a provider account, and its provider organisation, stand. */
export interface ProviderOrganisationClaim {
  /** The account's own link, if a member linked it. */
  readonly link: MemberIdentityRow | undefined;
  /** The member the account signs in as, registered or through its link: see `findSignedInMember`. */
  readonly signedIn: { readonly member: Member; readonly linked: boolean } | undefined;
  /** The Subspace organisation, other than its own, that the provider organisation is bound to. */
  readonly boundTo: string | null;
  /** The provider organisation's own Subspace organisation, if it exists, and whether it has members. */
  readonly own: { readonly id: string; readonly hasMembers: boolean } | null;
}

/** A provider organisation's accounts linked in a Subspace organisation. */
export interface ProviderBinding {
  readonly organisation: { readonly provider: Provider; readonly externalId: string };
  readonly provider: LinkProvider;
  readonly externalOrganisation: string;
  readonly accounts: number;
  /** Whether the Subspace organisation is the provider organisation's own, which binds nothing. */
  readonly own: boolean;
}

/**
 * One binding group as the query selects it. `organisationId` is the provider organisation's
 * external ID, as the query aliases it.
 */
export interface BindingRow {
  readonly organisationProvider: Provider;
  readonly organisationId: string;
  readonly provider: LinkProvider;
  readonly externalOrganisation: string;
  readonly accounts: number;
}

export const providerBinding = (row: BindingRow): ProviderBinding => ({
  organisation: { provider: row.organisationProvider, externalId: row.organisationId },
  provider: row.provider,
  externalOrganisation: row.externalOrganisation,
  accounts: row.accounts,
  own: row.organisationProvider === row.provider && row.organisationId === row.externalOrganisation,
});

/** Why the provider bindings command refused, in words safe to print on the API host. */
export class ReleaseRefused extends Error {}

export const organisationMissing = (organisation: { provider: Provider; externalId: string }) =>
  new ReleaseRefused(
    `There is no organisation ${organisation.provider}:${organisation.externalId}.`,
  );

/**
 * The audit row for one account that a release unlinks. The provider bindings command, not a
 * member, is the actor.
 */
export const unlinkedAudit = (
  organisationId: string,
  link: Pick<MemberIdentityRow, "id" | "userId" | "provider" | "externalOrganisation" | "subject">,
) => ({
  organisationId,
  actorType: "integration" as const,
  actorId: null,
  actorDisplayName: "Provider bindings command",
  source: "cli" as const,
  action: "memberIdentityUnlinked",
  entityType: "MemberIdentity",
  entityId: link.id,
  summary:
    "Unlinked a provider account on the API host, releasing its provider organisation from this organisation.",
  changes: {
    memberId: link.userId,
    provider: link.provider,
    externalOrganisation: link.externalOrganisation,
    subject: link.subject,
  },
});

/** The reads a backend supplies to the claim policy. Each runs in the caller's transaction. */
export interface ClaimReads<E, R> {
  readonly signedIn: (
    identity: PrincipalIdentity,
  ) => Effect.Effect<SignedInMember | undefined, E, R>;
  readonly own: (
    identity: PrincipalIdentity,
  ) => Effect.Effect<{ readonly id: string; readonly hasMembers: boolean } | undefined, E, R>;
  readonly link: (account: LinkableAccount) => Effect.Effect<MemberIdentityRow | undefined, E, R>;
  readonly boundTo: (
    account: LinkableAccount,
    ownId: string | undefined,
  ) => Effect.Effect<string | null, E, R>;
}

/**
 * The claim every backend reports, reading in the order the PostgreSQL claim always has. Only
 * WorkOS and Entra accounts have a link, and so a binding, and a binding never counts the
 * provider organisation's own Subspace organisation.
 */
export function providerOrganisationClaimWith<E, R>(
  identity: PrincipalIdentity,
  reads: ClaimReads<E, R>,
): Effect.Effect<ProviderOrganisationClaim, E, R> {
  return Effect.gen(function* () {
    const signedIn = yield* reads.signedIn(identity);
    const own = yield* reads.own(identity);
    const account = isLinkProvider(identity.provider)
      ? {
          provider: identity.provider,
          externalOrganisation: identity.externalOrganisation,
          subject: identity.subject,
        }
      : undefined;
    const link = account ? yield* reads.link(account) : undefined;
    const boundTo = account ? yield* reads.boundTo(account, own?.id) : null;
    return { link, signedIn, boundTo, own: own ?? null } satisfies ProviderOrganisationClaim;
  });
}
