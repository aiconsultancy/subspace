import { Effect } from "effect";
import type { VerifiedIdentity } from "../../auth";
import {
  isAdministrator,
  isKeyOnlySubject,
  isLinkProvider,
  type LinkProvider,
} from "../../identity";
import { type Caller, managedPersonWith } from "../../people";
import { identityConflict, identityTokenUnusable, problem } from "../../problems";
import { dateTime } from "../../validation";
import type {
  MemberIdentityRow,
  ProviderOrganisationClaim,
} from "../provider-organisations/contract";
import type { LinkConflict, LinkedIdentityStore, LinkReads } from "./contract";

export type Verify = (token: string) => Promise<VerifiedIdentity | null>;

/** How long after its issue a provider token links an account, in seconds. */
export const linkTokenMaxAge = 600;

export const identityDto = (row: MemberIdentityRow) => ({
  id: row.id,
  memberId: row.userId,
  provider: row.provider,
  externalOrganisation: row.externalOrganisation,
  subject: row.subject,
  createdAt: dateTime(row.createdAt),
});

const unusableToken = () =>
  identityTokenUnusable(
    `This token cannot link an account. Sign in with WorkOS or Entra again and send the new access token within ${linkTokenMaxAge / 60} minutes.`,
  );

/** The provider account a token proves, if it is a fresh WorkOS or Entra token for this API. */
const verifiedAccount = (verify: Verify, token: string) =>
  Effect.gen(function* () {
    const identity = yield* Effect.promise(() => verify(token));
    const now = Math.floor(Date.now() / 1000);
    if (
      !identity ||
      !isLinkProvider(identity.provider) ||
      isKeyOnlySubject(identity.subject) ||
      identity.issuedAt === undefined ||
      identity.issuedAt > now + 60 ||
      now - identity.issuedAt > linkTokenMaxAge
    )
      return yield* Effect.fail(unusableToken());
    return { ...identity, provider: identity.provider };
  });

/**
 * The refusal, if any, of linking `account` to the caller, from its provider organisation's claim
 * (see `providerOrganisationClaim`). An account linked or registered already is refused, unless it
 * is the caller's own link. A provider organisation bound to another organisation, or with its own
 * organisation's members, is refused. Its first link into an organisation other than its own binds
 * it there, so it needs an administrator, with an account that is the provider organisation's own:
 * for Entra, one whose token's `acct` claim says it is a member of the tenant, never a guest's,
 * whose tenant is not theirs to bind.
 */
const linkRefusal = (
  claim: ProviderOrganisationClaim,
  caller: Caller,
  account: VerifiedIdentity & { provider: LinkProvider },
) => {
  if (claim.signedIn)
    return identityConflict(
      claim.signedIn.linked
        ? "This account is linked to another member."
        : claim.signedIn.member.id === caller.id
          ? "This account is already your sign-in: it signs you in as this member, so there is nothing to link."
          : "This account is registered as a member already. Sign in with it there instead.",
    );
  if (claim.boundTo && claim.boundTo !== caller.organisationId)
    return identityConflict(
      "Accounts of this provider organisation are linked into another organisation.",
    );
  // The caller's organisation is the provider organisation's own: its members link freely.
  if (claim.own?.id === caller.organisationId) return undefined;
  if (claim.own?.hasMembers)
    return identityConflict(
      "This provider organisation has its own Subspace organisation with members. Sign in there instead.",
    );
  // Bound to the caller's organisation already: its members link their own accounts.
  if (claim.boundTo) return undefined;
  if (!isAdministrator(caller))
    return problem(
      403,
      "An administrator links the first account of this provider organisation, which lets its accounts be linked here.",
    );
  // Only a token that says outright that its account is the tenant's member binds the tenant:
  // without `acct`, a guest whose home tenant is this one looks like a member.
  if (account.provider === "entra" && !account.claims?.tenantMember)
    return problem(
      403,
      "Only a member of the tenant links its first account here, not a guest, and the access token must say so with the optional acct claim. Add acct to the API's access token and use a member's account.",
    );
  return undefined;
};

const conflictRefusal = (conflict: LinkConflict, provider: LinkProvider) =>
  conflict === "account"
    ? identityConflict("This account is linked to another member.")
    : identityConflict(
        `You have linked another ${provider === "entra" ? "Entra" : "WorkOS"} account. Unlink it first.`,
      );

/**
 * Links the provider account a fresh token proves to the caller, who must sign the request with
 * one of their paired devices, still unrevoked under the organisation's lock. Returns the existing
 * link when the caller has linked that account already.
 */
export function linkIdentityWith(
  store: LinkedIdentityStore,
  signedIn: Caller,
  token: string,
  verify: Verify,
) {
  return Effect.gen(function* () {
    if (!signedIn.keyCredential || signedIn.agentRank)
      return yield* Effect.fail(
        problem(403, "Link a provider account from one of your paired devices."),
      );
    const account = yield* verifiedAccount(verify, token);
    return yield* store.transaction((tx) =>
      Effect.gen(function* () {
        const claim = yield* tx.claim(account);
        yield* tx.lockOrganisation(signedIn.organisationId);
        // Under the lock that device revocation takes, so a device revoked before this commits
        // links nothing. A link committed earlier is the member's, not the device's: revoking the
        // device leaves it, and only unlinking it ends it.
        const caller = yield* tx.confirm(signedIn);
        if (claim.link?.userId === caller.id) return identityDto(claim.link);
        const refusal = linkRefusal(claim, caller, account);
        if (refusal) return yield* Effect.fail(refusal);
        const inserted = yield* tx.insert({
          organisationId: caller.organisationId,
          userId: caller.id,
          provider: account.provider,
          externalOrganisation: account.externalOrganisation,
          subject: account.subject,
        });
        if ("conflict" in inserted)
          return yield* Effect.fail(conflictRefusal(inserted.conflict, account.provider));
        yield* tx.audit(caller, {
          action: "memberIdentityLinked",
          entityType: "MemberIdentity",
          entityId: inserted.linked.id,
          summary: "Linked a provider account from a paired device.",
          changes: {
            memberId: caller.id,
            provider: inserted.linked.provider,
            externalOrganisation: inserted.linked.externalOrganisation,
            subject: inserted.linked.subject,
            credentialId: caller.keyCredential!.id,
          },
        });
        return identityDto(inserted.linked);
      }),
    );
  });
}

export function listIdentitiesWith(store: LinkReads, caller: Caller, memberId: string | null) {
  return Effect.gen(function* () {
    const owner = yield* managedPersonWith(store.people, caller, memberId);
    const rows = yield* store.linksOf(caller.organisationId, owner);
    return { items: rows.map(identityDto) };
  });
}

/**
 * Unlinks a provider account: it no longer signs in as the member, from its next request. The
 * member's devices and other accounts keep working. Unlinking the last account of a provider
 * organisation releases its binding, so it takes the provider organisation's lock, which linking
 * holds while it reads the claim, before the organisation's: a link never acts on a claim that an
 * unlink changed under it.
 */
export function unlinkIdentityWith(
  store: LinkedIdentityStore,
  signedIn: Caller,
  memberId: string | null,
  identityId: string,
) {
  return store.transaction((tx) =>
    Effect.gen(function* () {
      // The link's provider organisation, read without a lock to know which lock to take: the
      // link is read again, and deleted, under both locks.
      const candidate = yield* tx.target(signedIn.organisationId, identityId);
      if (candidate) yield* tx.lockProvider(candidate);
      yield* tx.lockOrganisation(signedIn.organisationId);
      const caller = yield* tx.confirm(signedIn);
      const owner = yield* managedPersonWith(tx.people, caller, memberId);
      const row = yield* tx.remove(caller.organisationId, owner, identityId);
      if (!row)
        return yield* Effect.fail(
          problem(404, "Linked account was not found. Use an ID from the member's accounts."),
        );
      yield* tx.audit(caller, {
        action: "memberIdentityUnlinked",
        entityType: "MemberIdentity",
        entityId: row.id,
        summary:
          owner === caller.id
            ? "Unlinked one of their provider accounts."
            : "Unlinked a member's provider account.",
        changes: {
          memberId: owner,
          provider: row.provider,
          externalOrganisation: row.externalOrganisation,
          subject: row.subject,
        },
      });
      return identityDto(row);
    }),
  );
}
