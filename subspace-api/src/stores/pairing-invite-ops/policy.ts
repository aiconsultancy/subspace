import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import {
  effectiveRole,
  type IssuerAuthority,
  issuerRoleSource,
  pairedSubject,
  pairedSubjectPrefix,
} from "../../identity";
import type { MemberRow } from "../member-lookup/lookup";
import { dateTime } from "../../validation";
import type { IssuingDevice, InviteRow, PairingInviteEdits } from "./contract";
import { mintPairingInvite } from "./protocol";

/**
 * Creates a person of the organisation who signs in only with paired devices until they link a
 * provider account, with a username allocated from their name and e-mail. Returns the row and
 * the audit fields of their registration, with `summary`, for the caller to record as its actor.
 */
export interface PairedPerson {
  readonly organisationId: string;
  readonly displayName: string;
  readonly email: string | null;
  readonly role: "admin" | "member";
  readonly reserved: ReadonlySet<string>;
  readonly summary: string;
}

export const insertPairedPersonWith = (edits: PairingInviteEdits, person: PairedPerson) =>
  Effect.gen(function* () {
    const id = randomUUID();
    const { organisationId, displayName, email, role } = person;
    const username = yield* edits.allocateUsername(
      organisationId,
      { name: displayName, email },
      person.reserved,
    );
    const member = yield* edits.insertMember({
      id,
      organisationId,
      subject: pairedSubject(id),
      displayName,
      email,
      role,
      username,
    });
    return {
      member,
      registered: {
        action: "memberRegistered",
        entityType: "Member",
        entityId: id,
        summary: person.summary,
        changes: { provider: "pairing", role, username },
      },
    };
  });

export type InviteValues = {
  readonly organisationId: string;
  readonly userId: string;
  readonly createdById?: string | null;
  readonly createdByCredentialId?: string | null;
  readonly issuerAuthority?: IssuerAuthority | null;
  readonly id?: string;
  /** The instant that dates both the revocation and the expiry; by default the database's clock. */
  readonly now?: Date;
} & ({ readonly lifetime: number } | { readonly expiresAt: Date });

/**
 * Issues a pairing invite for a person, and revokes the person's earlier pending invites, so that
 * only the newest one works. Returns the invite's row, its text, which is shown once, and the
 * revoked invites' IDs, for the caller to audit.
 */
export const issueInviteWith = (edits: PairingInviteEdits, values: InviteValues) =>
  Effect.gen(function* () {
    const { organisationId, userId } = values;
    const now = values.now ?? (yield* edits.now(organisationId));
    const expiresAt =
      "expiresAt" in values ? values.expiresAt : new Date(now.valueOf() + values.lifetime * 1000);
    const revokedInvites = yield* edits.revokePending(organisationId, userId, now);
    const id = values.id ?? randomUUID();
    const { token, hash } = mintPairingInvite(id);
    const invite = yield* edits.insertInvite({
      id,
      organisationId,
      userId,
      tokenHash: hash,
      expiresAt,
      createdById: values.createdById ?? null,
      createdByCredentialId: values.createdByCredentialId ?? null,
      issuerAuthority: values.issuerAuthority ?? null,
    });
    return { invite, token, revokedInvites };
  });

/**
 * Whether a person already signs in some way: with a provider account, registered or linked, or
 * with a device that was never revoked. Such a person pairs a further device from one they have.
 */
export const signsInWith = (
  edits: PairingInviteEdits,
  person: Pick<MemberRow, "id" | "organisationId" | "subject">,
  workosSignInDisabled: boolean,
) =>
  Effect.gen(function* () {
    if (!person.subject.startsWith(pairedSubjectPrefix)) {
      if (!workosSignInDisabled) return true;
      if ((yield* edits.organisationProvider(person.organisationId)) !== "workos") return true;
    }
    if (yield* edits.linkedAccount(person.organisationId, person.id, workosSignInDisabled))
      return true;
    return yield* edits.activeDevice(person.organisationId, person.id);
  });

/** The audit fields of a pending invite that a newer one for the same person replaced. */
export const inviteReplaced = (inviteId: string, memberId: string) => ({
  action: "pairingInviteRevoked",
  entityType: "PairingInvite",
  entityId: inviteId,
  summary: "Revoked a pending pairing invite: a newer one replaces it.",
  changes: { memberId },
});

/** The audit fields of an invite that `issueInvite` issued for `memberId`, with `summary`. */
export const inviteCreated = (invite: InviteRow, memberId: string, summary: string) => ({
  action: "pairingInviteCreated",
  entityType: "PairingInvite",
  entityId: invite.id,
  summary,
  changes: {
    memberId,
    expiresAt: dateTime(invite.expiresAt),
    createdByDeviceId: invite.createdByCredentialId,
  },
});

/**
 * Why an invite's issuer no longer vouches for it, if they do not, given the device that issued
 * it and its issuer as they stand now: the device is revoked, or, for another person's invite,
 * the issuer is deactivated or no longer an administrator from the source their role came from
 * when they issued it (`issuerAuthority`, see `issuerRoleSource`), under the deployment's
 * ENTRA_ADMIN_ROLE as it is now. So an invite issued with an Entra app role alone is refused once
 * the setting is removed, and one issued with the provisioned role once the provisioned or the
 * recorded token role is a member's, without the issuer signing in again. Redemption applies it
 * under the organisation's lock (`issuerRefusal`), and the pending list leaves out the invites it
 * refuses, so that the list shows only invites that still pair a device.
 */
export const issuerWithdrawal = (
  invite: Pick<InviteRow, "userId" | "createdById" | "createdByCredentialId" | "issuerAuthority">,
  device: Pick<IssuingDevice, "revokedAt"> | null | undefined,
  issuer: Pick<MemberRow, "active" | "agentRank" | "role" | "tokenRole"> | null | undefined,
  entraAdminRole: string | null,
) => {
  if (invite.createdByCredentialId && (!device || device.revokedAt)) return "issuing device";
  if (!invite.createdById || invite.createdById === invite.userId) return undefined;
  if (!issuer?.active || issuer.agentRank) return "issuer";
  const source = issuerRoleSource(invite.issuerAuthority, entraAdminRole);
  return source && effectiveRole(issuer, source) === "admin" ? undefined : "issuer role";
};

/**
 * `issuerWithdrawal` for an invite at redemption, reading its issuing device and its issuer in the
 * transaction that holds the organisation's lock.
 */
export const issuerRefusalWith = (
  edits: PairingInviteEdits,
  invite: InviteRow,
  entraAdminRole: string | null,
) =>
  Effect.gen(function* () {
    const device = invite.createdByCredentialId
      ? yield* edits.issuingDevice(invite.organisationId, invite.createdByCredentialId)
      : undefined;
    const issuer =
      invite.createdById && invite.createdById !== invite.userId
        ? yield* edits.issuer(invite.organisationId, invite.createdById)
        : undefined;
    return issuerWithdrawal(invite, device, issuer, entraAdminRole);
  });
