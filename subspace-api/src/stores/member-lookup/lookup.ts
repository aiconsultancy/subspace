import { Effect } from "effect";
import type { PrincipalIdentity } from "../../auth";
import { memberIdentities, type users } from "../../schema";

/** A member row in the PostgreSQL shape that the rest of the API reads. */
export type MemberRow = typeof users.$inferSelect & { readonly activityAt?: Date };

/** The provider account a sign-in presents, which every backend matches by provider, organisation and subject. */
export type SignInAccount = Pick<
  PrincipalIdentity,
  "provider" | "externalOrganisation" | "subject"
>;

/** Reserved for accounts that sign in with key credentials, never provider tokens. */
export const keyOnlySubjectPrefix = "subspace-agent:";
export const pairedSubjectPrefix = "subspace-member:";
export const reservedSubjectPrefixes = [keyOnlySubjectPrefix, pairedSubjectPrefix] as const;
export const isKeyOnlySubject = (subject: string) =>
  reservedSubjectPrefixes.some((prefix) => subject.startsWith(prefix));

/** The providers whose accounts a member can link, as the schema names them. */
export const linkProviders = memberIdentities.provider.enumValues;
export type LinkProvider = (typeof linkProviders)[number];
export const isLinkProvider = (provider: string): provider is LinkProvider =>
  (linkProviders as readonly string[]).includes(provider);

/** An account of a provider whose accounts can be linked. */
export type LinkableAccount = SignInAccount & { readonly provider: LinkProvider };

/** A member a backend matched, with the fleet and ship that their references name, if any. */
export interface MatchedMember {
  readonly activityAt?: Date | null;
  readonly member: MemberRow;
  readonly fleet: string | null;
  readonly ship: string | null;
}

/** The member a sign-in acts as, and whether a linked account found them rather than their registration. */
export interface SignedInMember {
  readonly member: MemberRow;
  readonly linked: boolean;
}

/**
 * The member with their agent placement: the fleet and ship their references name, otherwise the
 * legacy names the row still holds.
 */
export const withAgentPlacement = ({
  member,
  fleet,
  ship,
  activityAt,
}: MatchedMember): MemberRow => ({
  ...(activityAt && { activityAt }),
  ...member,
  agentFleet: fleet ?? member.agentFleet,
  agentShip: ship ?? member.agentShip,
});

/**
 * The member a sign-in acts as, in the order every backend shares. A subject with a reserved
 * prefix matches no account. The member registered under the account in its provider organisation
 * comes first; only then, for a provider whose accounts can be linked, the member that linked it.
 * Each backend supplies both reads.
 */
export function resolveSignedInMember<E, R>(
  account: SignInAccount,
  readRegistered: () => Effect.Effect<MatchedMember | undefined, E, R>,
  readLinked: (account: LinkableAccount) => Effect.Effect<MatchedMember | undefined, E, R>,
): Effect.Effect<SignedInMember | undefined, E, R> {
  return Effect.gen(function* () {
    if (isKeyOnlySubject(account.subject)) return undefined;
    const registered = yield* readRegistered();
    if (registered) return { member: withAgentPlacement(registered), linked: false };
    if (!isLinkProvider(account.provider)) return undefined;
    const linked = yield* readLinked({ ...account, provider: account.provider });
    return linked ? { member: withAgentPlacement(linked), linked: true } : undefined;
  });
}
