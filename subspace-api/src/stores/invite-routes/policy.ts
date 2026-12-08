import { Effect, Exit, Result } from "effect";
import { type Coordinator, createNetworkInvite, expireNetworkInvite } from "../../headscale";
import type { InvitePolicy } from "../../invites";
import {
  effectiveRole,
  type Member,
  issuerAuthorityOf,
  otherSignInRoleSource,
} from "../../identity";
import {
  adminOnly,
  type Caller,
  type ConfirmedCaller,
  confirmCallerWith,
  managedPersonWith,
  memberNotFound,
} from "../../people";
import { defaultInviteLifetime } from "../../pairing-invites";
import {
  memberSignsIn,
  pairingUnavailable,
  problem,
  problemTypes,
  typedProblem,
} from "../../problems";
import { dateTime, dateTimeOrNull } from "../../validation";
import type { InviteRow } from "../pairing-invite-ops/contract";
import {
  insertPairedPersonWith,
  inviteCreated,
  inviteReplaced,
  issueInviteWith,
  issuerWithdrawal,
  signsInWith,
} from "../pairing-invite-ops/policy";
import type { InviteRouteEdits, InviteRouteStore } from "./contract";

/** An administrator's invite for a person who already exists, named by ID. */
export interface MemberInviteRequest {
  readonly memberId: string;
  readonly expiresInSeconds?: number;
  readonly headscaleCoordinator?: string;
}

/** An administrator's invite for a new person, who is created to be paired. */
export interface PersonInviteRequest {
  readonly displayName: string;
  readonly email?: string | null;
  readonly role?: "admin" | "member";
  readonly requestId?: string;
  readonly expiresInSeconds?: number;
  readonly headscaleCoordinator?: string;
}

export type PairingInviteRequest = MemberInviteRequest | PersonInviteRequest;

export interface OwnPairingInviteRequest {
  readonly expiresInSeconds?: number;
  readonly headscaleCoordinator?: string;
}

/** An invite as the API shows it: its record, never its text. */
export const inviteDto = (row: InviteRow) => ({
  id: row.id,
  memberId: row.userId,
  createdAt: dateTime(row.createdAt),
  expiresAt: dateTime(row.expiresAt),
  redeemedAt: dateTimeOrNull(row.redeemedAt),
  revokedAt: dateTimeOrNull(row.revokedAt),
  createdByUserId: row.createdById,
  createdByDeviceId: row.createdByCredentialId,
});

/** The enrolment key a coordinator minted for an invite, which is shown once with the invite. */
interface NetworkInvite {
  readonly id: string;
  readonly key: string;
}

type PreparedInvite = { readonly plan: IssuancePlan; readonly network: NetworkInvite };
type InviteSettings = {
  readonly expiresInSeconds?: number;
  readonly headscaleCoordinator?: string;
};

/**
 * What an issuance decides before any enrolment key is minted, in a read that writes nothing: the
 * instant both the key and the invite expire at, the administrator role the key is minted for, and
 * the coordinator it is minted on, or null when the invite is not enrolled with one.
 */
interface IssuancePlan {
  readonly expiresAt: Date;
  readonly administrator: boolean;
  readonly coordinator: Coordinator;
}

const stale = () => problem(409, "The invite changed while it was being issued. Try again.");

const lapsed = () => problem(409, "The invite's lifetime ended before it was issued. Try again.");

const administratorOf = (member: Pick<Member, "role" | "tokenRole">, policy: InvitePolicy) =>
  effectiveRole(member, otherSignInRoleSource(policy)) === "admin";

const ownAdministrator = (caller: ConfirmedCaller) =>
  caller.provisionedRole === "admin" && caller.role === "admin";

/**
 * The person an administrator's invite pairs a device for: a new person, who signs in only with
 * paired devices until they link a provider account, or an active person who has no other way to
 * sign in, such as one whose only device was lost. An invite never pairs a device for a person who
 * signs in, which would let the administrator act as them. Named by ID, the person is only read.
 */
const pairedPersonOf = (
  edits: InviteRouteEdits,
  caller: Caller,
  memberId: string,
  policy: InvitePolicy,
) =>
  Effect.gen(function* () {
    const person = yield* edits.people(caller.organisationId, memberId);
    if (!person) return yield* Effect.fail(memberNotFound());
    if (!person.active)
      return yield* Effect.fail(
        problem(409, "This member is deactivated. Reactivate them before pairing a device."),
      );
    if (yield* signsInWith(edits, person, policy.workosSignInDisabled))
      return yield* Effect.fail(memberSignsIn());
    return person;
  });

/** The person an administrator's invite is for, creating a new person in the transaction. */
const inviteeOf = (
  edits: InviteRouteEdits,
  caller: ConfirmedCaller,
  payload: PairingInviteRequest,
  policy: InvitePolicy,
) =>
  Effect.gen(function* () {
    if ("memberId" in payload) {
      const member = yield* pairedPersonOf(edits, caller, payload.memberId, policy);
      return { member, created: false };
    }
    const { member, registered } = yield* insertPairedPersonWith(edits, {
      organisationId: caller.organisationId,
      displayName: payload.displayName,
      email: payload.email ?? null,
      role: payload.role ?? "member",
      reserved: policy.reservedUsernames,
      summary: "Registered a member to pair their device.",
    });
    yield* edits.audit(caller, registered);
    return { member, created: true };
  });

const inviteCoordinator = (policy: InvitePolicy, caller: Caller, requested: string | undefined) => {
  const config = policy.headscale;
  return config?.organisationId === caller.organisationId && config.url === requested
    ? Effect.succeed(config)
    : Effect.fail(problem(404, "Managed Headscale enrolment is unavailable."));
};

const sameCoordinator = (a: Coordinator, b: Coordinator) =>
  a.url === b.url && a.organisationId === b.organisationId;

const checkMemberInviteRequest = (edits: InviteRouteEdits, caller: Caller, requestId: string) =>
  Effect.gen(function* () {
    const previous = yield* edits.requestInvite(caller.organisationId, requestId);
    if (previous)
      return yield* Effect.fail({
        ...typedProblem(
          409,
          problemTypes.memberInviteExists,
          "This invite request already committed.",
        ),
        memberId: previous.memberId,
      });
  });

/**
 * The deadline and the authority an invite is minted under, decided from the database's clock at
 * the preflight. The deadline is the clock plus the lifetime, so the key and the invite expire at
 * one instant.
 */
const planWith = (
  edits: InviteRouteEdits,
  caller: ConfirmedCaller,
  administrator: boolean,
  requested: InviteSettings,
  policy: InvitePolicy,
) =>
  Effect.gen(function* () {
    const now = yield* edits.now(caller.organisationId);
    const expiresAt = new Date(
      now.valueOf() + (requested.expiresInSeconds ?? defaultInviteLifetime) * 1000,
    );
    if (expiresAt.valueOf() <= now.valueOf()) return yield* Effect.fail(lapsed());
    const coordinator = yield* inviteCoordinator(policy, caller, requested.headscaleCoordinator);
    const plan: IssuancePlan = { expiresAt, administrator, coordinator };
    return plan;
  });

/**
 * Writes and audits an invite in the final transaction, under the organisation's lock (PostgreSQL)
 * or the write lock (SQLite), for the deadline and authority of `plan`. The earlier pending invites
 * of the person are revoked at the transaction's own instant, and the key's coordinator, role and
 * deadline must still be those the key was minted for, or the issuance is stale and refused.
 */
const issueAudited = (
  edits: InviteRouteEdits,
  caller: ConfirmedCaller,
  member: { id: string; created: boolean; administrator: boolean; requestId?: string },
  requested: InviteSettings,
  prepared: PreparedInvite | null,
  policy: InvitePolicy,
) =>
  Effect.gen(function* () {
    const now = yield* edits.now(caller.organisationId);
    if (prepared) {
      const { plan } = prepared;
      if (plan.expiresAt.valueOf() <= now.valueOf()) return yield* Effect.fail(lapsed());
      if (member.administrator !== plan.administrator) return yield* Effect.fail(stale());
      const coordinator = yield* inviteCoordinator(policy, caller, requested.headscaleCoordinator);
      if (!sameCoordinator(coordinator, plan.coordinator)) return yield* Effect.fail(stale());
    }
    const { invite, token, revokedInvites } = yield* issueInviteWith(edits, {
      id: member.requestId,
      organisationId: caller.organisationId,
      userId: member.id,
      now,
      ...(prepared
        ? { expiresAt: prepared.plan.expiresAt }
        : { lifetime: requested.expiresInSeconds ?? defaultInviteLifetime }),
      createdById: caller.id,
      createdByCredentialId: caller.keyCredential?.id ?? null,
      // Another person's invite needs an administrator: record where that role came from, which
      // redemption checks again.
      issuerAuthority:
        member.id === caller.id
          ? null
          : issuerAuthorityOf(caller.roleSource, caller.provisionedRole),
    });
    for (const row of revokedInvites) yield* edits.audit(caller, inviteReplaced(row.id, member.id));
    yield* edits.audit(
      caller,
      inviteCreated(
        invite,
        member.id,
        member.id === caller.id
          ? "Issued a pairing invite for another of their devices."
          : "Issued a pairing invite.",
      ),
    );
    if (prepared)
      yield* edits.recordNetwork(invite.id, {
        keyId: prepared.network.id,
        coordinator: prepared.plan.coordinator.url,
        operator: Boolean(prepared.plan.coordinator.operatorUser && member.administrator),
      });
    return {
      inviteId: invite.id,
      memberId: member.id,
      memberCreated: member.created,
      invite: token,
      expiresAt: dateTime(invite.expiresAt),
      ...(prepared
        ? { network: { key: prepared.network.key, coordinator: prepared.plan.coordinator.url } }
        : {}),
    };
  });

/**
 * Expires an enrolment key whose transaction did not commit: the transaction failed, or it was
 * interrupted. An interruption can land after the commit, so the database is asked first: an
 * invite that names the key keeps it. If the database cannot be asked, the key is kept, and it
 * expires at the deadline it was minted for, as does one whose expiry fails.
 */
const releaseUncommitted = (
  store: InviteRouteStore,
  organisationId: string,
  coordinator: Coordinator,
  keyId: string,
) =>
  Effect.gen(function* () {
    const named = yield* Effect.result(
      store.snapshot((edits) => edits.networkInvite(organisationId, coordinator.url, keyId)),
    );
    if (Result.isFailure(named))
      return yield* Effect.logWarning(
        "Could not tell whether an enrolment key was used; it expires at its deadline.",
      );
    if (named.success) return;
    yield* Effect.tryPromise({
      try: () => expireNetworkInvite(coordinator, keyId),
      catch: (cause) => cause,
    }).pipe(
      Effect.catch(() =>
        Effect.logWarning("Could not expire an unused enrolment key; it expires at its deadline."),
      ),
    );
  });

/**
 * Runs the final transaction with the enrolment key minted for `plan`. The key is minted before
 * the transaction, so the coordinator's latency never holds the database's write lock. A key whose
 * transaction does not commit is expired when the acquisition is released: see `releaseUncommitted`.
 */
const withOptionalEnrolment = <A, E, F>(
  store: InviteRouteStore,
  organisationId: string,
  requested: InviteSettings,
  prepare: (edits: InviteRouteEdits) => Effect.Effect<IssuancePlan, F>,
  work: (edits: InviteRouteEdits, prepared: PreparedInvite | null) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    if (requested.headscaleCoordinator === undefined)
      return yield* store.transaction((edits) => work(edits, null), organisationId);
    const plan = yield* store.snapshot(prepare);
    const { coordinator } = plan;
    return yield* Effect.acquireUseRelease(
      createNetworkInvite(coordinator, plan.expiresAt, plan.administrator),
      (network) => store.transaction((edits) => work(edits, { plan, network }), organisationId),
      (network, exit) =>
        Exit.isSuccess(exit)
          ? Effect.void
          : releaseUncommitted(store, organisationId, coordinator, network.id),
    );
  });

const adminPlanWith = (
  edits: InviteRouteEdits,
  caller: Caller,
  payload: PairingInviteRequest,
  policy: InvitePolicy,
) =>
  Effect.gen(function* () {
    const confirmed = yield* confirmCallerWith(edits.callerRecheck, caller);
    yield* adminOnly(confirmed);
    const requestId = "requestId" in payload ? payload.requestId : undefined;
    if (requestId) yield* checkMemberInviteRequest(edits, confirmed, requestId);
    const administrator =
      "memberId" in payload
        ? administratorOf(yield* pairedPersonOf(edits, confirmed, payload.memberId, policy), policy)
        : administratorOf({ role: payload.role ?? "member", tokenRole: null }, policy);
    return yield* planWith(edits, confirmed, administrator, payload, policy);
  });

const issueAdmin = (
  edits: InviteRouteEdits,
  caller: Caller,
  payload: PairingInviteRequest,
  policy: InvitePolicy,
  prepared: PreparedInvite | null,
) =>
  Effect.gen(function* () {
    const confirmed = yield* confirmCallerWith(edits.callerRecheck, caller);
    yield* adminOnly(confirmed);
    const requestId = "requestId" in payload ? payload.requestId : undefined;
    if (requestId) yield* checkMemberInviteRequest(edits, confirmed, requestId);
    const invitee = yield* inviteeOf(edits, confirmed, payload, policy);
    return yield* issueAudited(
      edits,
      confirmed,
      {
        id: invitee.member.id,
        created: invitee.created,
        requestId,
        administrator: administratorOf(invitee.member, policy),
      },
      payload,
      prepared,
      policy,
    );
  });

/**
 * An administrator issues a pairing invite. The preflight decides it from the database's clock
 * and the authority it checks, in a read that writes nothing and refuses before any key is minted.
 * The enrolment key is minted with the deadline and role it decided, and the final transaction
 * checks them again under the lock, expiring the key if it does not commit.
 */
export const issuePairingInviteWith = (
  store: InviteRouteStore,
  caller: Caller,
  payload: PairingInviteRequest,
  policy: InvitePolicy,
) =>
  Effect.gen(function* () {
    yield* adminOnly(caller);
    if (!policy.audience) return yield* Effect.fail(pairingUnavailable());
    return yield* withOptionalEnrolment(
      store,
      caller.organisationId,
      payload,
      (edits) => adminPlanWith(edits, caller, payload, policy),
      (edits, prepared) => issueAdmin(edits, caller, payload, policy, prepared),
    );
  });

const ownPlanWith = (
  edits: InviteRouteEdits,
  caller: Caller,
  payload: OwnPairingInviteRequest,
  policy: InvitePolicy,
) =>
  Effect.gen(function* () {
    const confirmed = yield* confirmCallerWith(edits.callerRecheck, caller);
    yield* managedPersonWith(edits.people, confirmed, null);
    return yield* planWith(edits, confirmed, ownAdministrator(confirmed), payload, policy);
  });

const issueOwn = (
  edits: InviteRouteEdits,
  caller: Caller,
  payload: OwnPairingInviteRequest,
  policy: InvitePolicy,
  prepared: PreparedInvite | null,
) =>
  Effect.gen(function* () {
    const confirmed = yield* confirmCallerWith(edits.callerRecheck, caller);
    const self = yield* managedPersonWith(edits.people, confirmed, null);
    return yield* issueAudited(
      edits,
      confirmed,
      { id: self, created: false, administrator: ownAdministrator(confirmed) },
      payload,
      prepared,
      policy,
    );
  });

/**
 * A person who signs in, with a provider account or a paired device, issues an invite to pair
 * another of their own devices, decided and minted as `issuePairingInviteWith` decides and mints.
 */
export const issueOwnPairingInviteWith = (
  store: InviteRouteStore,
  caller: Caller,
  payload: OwnPairingInviteRequest,
  policy: InvitePolicy,
) =>
  Effect.gen(function* () {
    if (!policy.audience) return yield* Effect.fail(pairingUnavailable());
    return yield* withOptionalEnrolment(
      store,
      caller.organisationId,
      payload,
      (edits) => ownPlanWith(edits, caller, payload, policy),
      (edits, prepared) => issueOwn(edits, caller, payload, policy, prepared),
    );
  });

/** Read the caller's own device invite, including after it has been spent. */
export const ownPairingInviteWith = (store: InviteRouteStore, caller: Caller, inviteId: string) =>
  store.snapshot((edits) =>
    Effect.gen(function* () {
      const row = yield* edits.inviteRow(caller.organisationId, inviteId);
      if (caller.agentRank || row?.userId !== caller.id || row.createdById !== caller.id)
        return yield* Effect.fail(problem(404, "Pairing invite was not found."));
      const device = row.redeemedAt
        ? yield* edits.redeemedDevice(caller.organisationId, inviteId)
        : undefined;
      return { ...inviteDto(row), redeemedDevice: device ?? null };
    }),
  );

/**
 * The issuer cancels a pending invite they issued, from any of their devices or their provider
 * account. Only a pending invite can be cancelled: an invite that was just redeemed stays spent
 * and its device keeps working, and one already revoked or expired is left unchanged. Both are a
 * conflict, and another member's invite is not found, so that its existence is not revealed. The
 * guarded update and the redemption share the organisation's transaction, so whichever commits
 * first decides the outcome.
 */
export const cancelOwnPairingInviteWith = (
  store: InviteRouteStore,
  caller: Caller,
  inviteId: string,
) =>
  Effect.gen(function* () {
    if (caller.agentRank) return yield* Effect.fail(problem(404, "Pairing invite was not found."));
    return yield* store.transaction(
      (edits) =>
        Effect.gen(function* () {
          const confirmed = yield* confirmCallerWith(edits.callerRecheck, caller);
          const cancelled = yield* edits.revokeOwnPendingInvite(
            caller.organisationId,
            inviteId,
            confirmed.id,
            new Date(),
          );
          if (cancelled) {
            yield* edits.audit(confirmed, {
              action: "pairingInviteRevoked",
              entityType: "PairingInvite",
              entityId: cancelled.id,
              summary: "Cancelled a pending pairing invite.",
              changes: { memberId: cancelled.userId },
            });
            return inviteDto(cancelled);
          }
          const row = yield* edits.inviteRow(caller.organisationId, inviteId);
          if (!row || row.userId !== confirmed.id || row.createdById !== confirmed.id)
            return yield* Effect.fail(problem(404, "Pairing invite was not found."));
          return yield* Effect.fail(
            problem(
              409,
              "Only a pending invite can be cancelled. This invite was redeemed, revoked or expired.",
            ),
          );
        }),
      caller.organisationId,
    );
  });

/**
 * An administrator lists the organisation's pending invites, newest first: those that would pair
 * a device now. Stored invites whose issuer no longer vouches for them, which redemption refuses,
 * are left out by the same rule (`issuerWithdrawal`).
 */
export const listPendingInvitesWith = (
  store: InviteRouteStore,
  caller: Caller,
  policy: InvitePolicy,
) =>
  Effect.gen(function* () {
    yield* adminOnly(caller);
    const rows = yield* store.pendingInvites(caller.organisationId);
    return {
      items: rows
        .filter(
          (row) => !issuerWithdrawal(row.invite, row.device, row.issuer, policy.entraAdminRole),
        )
        .map((row) => inviteDto(row.invite)),
    };
  });

/**
 * An administrator revokes an invite. Revoking an invite that is spent, expired or revoked
 * returns it unchanged.
 */
export const revokeInviteWith = (store: InviteRouteStore, caller: Caller, inviteId: string) =>
  Effect.gen(function* () {
    yield* adminOnly(caller);
    return yield* store.transaction(
      (edits) =>
        Effect.gen(function* () {
          const confirmed = yield* confirmCallerWith(edits.callerRecheck, caller);
          yield* adminOnly(confirmed);
          const revoked = yield* edits.revokePendingInvite(
            caller.organisationId,
            inviteId,
            new Date(),
          );
          if (revoked) {
            yield* edits.audit(confirmed, {
              action: "pairingInviteRevoked",
              entityType: "PairingInvite",
              entityId: revoked.id,
              summary: "Revoked a pending pairing invite.",
              changes: { memberId: revoked.userId },
            });
            return inviteDto(revoked);
          }
          const row = yield* edits.inviteRow(caller.organisationId, inviteId);
          if (!row)
            return yield* Effect.fail(
              problem(404, "Pairing invite was not found. Use an ID from the pending invites."),
            );
          return inviteDto(row);
        }),
      caller.organisationId,
    );
  });
