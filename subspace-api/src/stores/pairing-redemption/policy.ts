import { Effect, Result } from "effect";
import type { Provider } from "../../config";
import { hasConstraint } from "../../fleets";
import { type Coordinator, networkInviteUsed } from "../../headscale";
import { effectiveRole, type Member, otherSignInRoleSource } from "../../identity";
import { sameHash } from "../../one-time-tokens";
import { isProblem, problemTypes, typedProblem } from "../../problems";
import { readCertificate, registerCertificate } from "../credential-management/policy";
import type { InviteRow } from "../pairing-invite-ops/contract";
import { issuerRefusalWith, signsInWith } from "../pairing-invite-ops/policy";
import { readPairingInvite } from "../pairing-invite-ops/protocol";
import type { LockedInvite, RedemptionStore } from "./contract";

/**
 * The scopes a paired device's credential carries. A paired device signs API requests and may ask
 * for an IRC password, which is bound to it: see `irc.ts`. It never signs in to IRC with its
 * certificate, which only an agent's key may.
 */
export const deviceScopes = ["api", "irc"] as const;

/** The deployment settings that decide whether an invite still pairs a device. */
export interface RedemptionSettings {
  readonly providers: ReadonlySet<Provider>;
  readonly workosSignInDisabled: boolean;
  readonly entraAdminRole: string | null;
  readonly headscale?: Coordinator | null;
}

export interface RedemptionRequest {
  readonly invite: string;
  readonly certificate: string;
  readonly label?: string | null;
}

const unusableDetail = "This pairing invite cannot be used. Ask for a new invite.";

/**
 * The one refusal of an invite, whatever the reason, so that its answer tells nothing about
 * which invites exist. The reason goes to a debug log line; the invite never does.
 */
const unusable = (reason: string) =>
  Effect.logDebug("Pairing invite refused", { reason }).pipe(
    Effect.andThen(
      Effect.fail(typedProblem(401, problemTypes.pairingInviteUnusable, unusableDetail)),
    ),
  );

/**
 * Why a stored invite no longer pairs anything, if it does not. Whether it has expired is the
 * database's answer, not this process's clock: see `redeemWith`.
 */
function spent(invite: InviteRow, expired: boolean) {
  if (invite.revokedAt) return "revoked";
  if (invite.redeemedAt) return "used";
  if (expired) return "expired";
  return undefined;
}

/**
 * The coordinator's answer on whether an invite's enrolment key was used, asked before the
 * transaction so that the coordinator's latency never holds the database's write lock. The answer
 * is advisory: the transaction uses it only for the same key, and only while the invite still
 * pairs a device. An invite that is already spent is not asked about at all.
 */
function networkAnswer(settings: RedemptionSettings, found: LockedInvite) {
  const { headscaleKeyId: keyId, headscaleCoordinator: coordinator } = found.invite;
  if (!keyId || !coordinator || spent(found.invite, found.expired))
    return Effect.succeed(undefined);
  return networkInviteUsed(settings.headscale ?? null, coordinator, keyId).pipe(
    Effect.result,
    Effect.map((used) => ({ keyId, coordinator, used })),
  );
}

/**
 * Registers the certificate as a device credential of the invite's member and spends the invite,
 * under the organisation's lock in PostgreSQL or the write lock in SQLite. The shape and the
 * certificate are checked first, and the invite's secret is compared before any transaction, so
 * that a caller who knows only an invite's row ID can neither learn from a lock wait that the row
 * exists nor contend with real writes. Inside the transaction the secret is compared again, and
 * expiry is judged by the database's clock, so replicas whose clocks differ agree: once one refuses
 * an invite as expired, no redemption that takes the lock later can pair with it. The member must
 * be an active person of an organisation this deployment serves, and the invite's issuer must still
 * vouch for it. The coordinator's answer on the invite's enrolment key is taken before the
 * transaction, so its latency never holds the write lock, and the transaction uses it only for
 * that same key. The credential, the spent invite and both audit rows commit together or not at all.
 */
export function redeemWith(
  store: RedemptionStore,
  settings: RedemptionSettings,
  request: RedemptionRequest,
) {
  return Effect.gen(function* () {
    const read = readPairingInvite(request.invite);
    if (!read) return yield* unusable("shape");
    const certificate = yield* readCertificate(request.certificate).pipe(
      Effect.mapError((refusal) => ({ ...refusal, type: problemTypes.invalidRequest })),
    );
    const found = yield* store.lookupInvite(read.id);
    if (!found || !sameHash(read.hash, found.invite.tokenHash)) return yield* unusable("unknown");
    const answer = yield* networkAnswer(settings, found);
    return yield* store.transaction(found.invite.organisationId, (tx) =>
      Effect.gen(function* () {
        const locked = yield* tx.lockInvite(found.invite.organisationId, read.id);
        if (!locked || !sameHash(read.hash, locked.invite.tokenHash))
          return yield* unusable("unknown");
        const { invite } = locked;
        const reason = spent(invite, locked.expired);
        if (reason) return yield* unusable(reason);
        const person = yield* tx.member(invite.organisationId, invite.userId);
        if (!person || person.member.agentRank || !person.member.active)
          return yield* unusable("member");
        if (!settings.providers.has(person.provider)) return yield* unusable("organisation");
        if (
          invite.headscaleOperator &&
          effectiveRole(person.member, otherSignInRoleSource(settings)) !== "admin"
        ) {
          return yield* unusable("operator role withdrawn");
        }
        if (invite.headscaleKeyId && invite.headscaleCoordinator) {
          if (
            answer?.keyId !== invite.headscaleKeyId ||
            answer.coordinator !== invite.headscaleCoordinator
          )
            return yield* unusable("network changed");
          if (Result.isFailure(answer.used)) return yield* Effect.fail(answer.used.failure);
          if (!answer.used.success) return yield* unusable("network not enrolled");
        }
        const withdrawn = yield* issuerRefusalWith(tx.invites, invite, settings.entraAdminRole);
        if (withdrawn) return yield* unusable(withdrawn);
        if (
          invite.createdById &&
          invite.createdById !== invite.userId &&
          (yield* signsInWith(tx.invites, person.member, settings.workosSignInDisabled))
        ) {
          return yield* unusable("member has a sign-in");
        }
        const member: Member = person.member;

        const credential = yield* registerCertificate(tx.credentials, {
          organisationId: invite.organisationId,
          userId: member.id,
          certificate,
          scopes: deviceScopes,
          label: request.label ?? null,
          pairingInviteId: invite.id,
        }).pipe(
          // Its only problem: the certificate is already registered, or was revoked (409).
          Effect.mapError((error) =>
            isProblem(error) ? { ...error, type: problemTypes.credentialConflict } : error,
          ),
          Effect.catchIf(
            (error) => hasConstraint(error, store.spentConstraint),
            () => unusable("used"),
          ),
        );
        yield* tx.consume(invite.id, new Date());
        yield* tx.audit(member, {
          action: "deviceCredentialAdded",
          entityType: "DeviceCredential",
          entityId: credential.id,
          summary: "Paired a device with a pairing invite.",
          changes: {
            memberId: member.id,
            fingerprint: credential.fingerprint,
            scopes: credential.scopes,
            pairingInviteId: invite.id,
          },
        });
        yield* tx.audit(member, {
          action: "pairingInviteRedeemed",
          entityType: "PairingInvite",
          entityId: invite.id,
          summary: "Redeemed a pairing invite.",
          changes: { memberId: member.id, credentialId: credential.id },
        });
        return {
          memberId: member.id,
          organisationId: member.organisationId,
          credentialId: credential.id,
          fingerprint: credential.fingerprint,
        };
      }),
    );
  });
}
