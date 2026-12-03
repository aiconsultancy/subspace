import { Effect } from "effect";
import { revokeDevicesWith } from "../../device-revocation";
import type { AuditFields } from "../audit/contract";
import {
  insertPairedPersonWith,
  inviteCreated,
  inviteReplaced,
  issueInviteWith,
} from "../pairing-invite-ops/policy";
import type {
  HostAudit,
  OrganisationLock,
  OwnerBootstrap,
  OwnerBootstrapEdits,
  OwnerEdits,
  OwnerRequest,
} from "./contract";

/** Why the bootstrap command refused, in words safe to print on the API host. */
export class BootstrapRefused extends Error {}

/** An audit row written by the owner bootstrap command on the API host, not by a member. */
export const hostAudit = (organisationId: string, fields: AuditFields): HostAudit => ({
  ...fields,
  organisationId,
  actorType: "integration",
  actorId: null,
  actorDisplayName: "Owner bootstrap",
  source: "cli",
});

/**
 * The pairing organisation's ID, created if it is new, and locked: `FOR NO KEY UPDATE` by default,
 * as every write to its members takes it, or `FOR UPDATE` for a transaction that will also write
 * initiatives, so that it takes the stronger lock first and never upgrades it while holding other
 * rows.
 */
export const ensureOrganisationWith = (
  edits: OwnerEdits,
  externalId: string,
  lock: OrganisationLock = "no key update",
) =>
  Effect.gen(function* () {
    const organisation = yield* edits.organisation(externalId);
    yield* edits.lock(organisation.id, lock);
    return organisation;
  });

/**
 * The organisation's owner, its earliest administrator with a paired-only subject, created with
 * the request's name if there is none. A deactivated owner is never replaced, and is restored only
 * by `auth:owner` with `reactivate`. The caller holds the organisation lock acquired by
 * `ensureOrganisationWith` and attributes any new owner registration to its own CLI audit actor.
 */
export const ensureOwnerWith = (
  edits: OwnerBootstrapEdits,
  organisationId: string,
  request: OwnerRequest,
) =>
  Effect.gen(function* () {
    // Locked before `active` is read, so a concurrent change to the owner, such as a direct
    // deactivation, either commits first and is seen here or waits for this invite.
    const existing = yield* edits.owner(organisationId);
    if (existing?.active) return { owner: existing, reactivated: false };
    if (existing) {
      if (request.command === "auth:provision-fleet")
        return yield* Effect.fail(
          new BootstrapRefused(
            `The owner ${existing.displayName} is deactivated. Use auth:owner with --reactivate to restore them before provisioning.`,
          ),
        );
      if (!request.reactivate)
        return yield* Effect.fail(
          new BootstrapRefused(
            `The owner ${existing.displayName} is deactivated. Rerun with --reactivate to restore them.`,
          ),
        );
      yield* edits.activate(existing.id);
      return { owner: { ...existing, active: true }, reactivated: true };
    }
    if (request.command === "auth:owner" && request.reactivate)
      return yield* Effect.fail(
        new BootstrapRefused(
          "There is no owner to reactivate. Run without --reactivate to create one.",
        ),
      );
    if (!request.displayName)
      return yield* Effect.fail(
        new BootstrapRefused(
          request.command === "auth:owner"
            ? "Give the owner's name with --name."
            : "Give the owner's name in the fleet specification.",
        ),
      );
    const { member, registered } = yield* insertPairedPersonWith(edits, {
      organisationId,
      displayName: request.displayName,
      email: request.email ?? null,
      role: "admin",
      reserved: request.reserved,
      summary: "Registered the organisation's owner on the API host.",
    });
    return { owner: member, registered, reactivated: false };
  });

/**
 * Settles the owner's device credentials that are not revoked, oldest first: `revoke` revokes
 * them, and what they issued, as the device routes do (see `revokeDevicesWith`), and `keep` lets a
 * reactivated owner's sign in again. Reactivating an owner who has any needs one of the two: they
 * would sign in again, and the owner may have been deactivated because one was compromised. The
 * organisation is locked, so no device is paired or revoked until the bootstrap commits, and a
 * refusal rolls the whole bootstrap back.
 */
const settleDevices = (
  edits: OwnerBootstrapEdits,
  owner: { readonly id: string; readonly organisationId: string; readonly displayName: string },
  reactivated: boolean,
  choice: OwnerBootstrap["devices"],
  now: Date,
) =>
  Effect.gen(function* () {
    const devices = yield* edits.devices(owner.organisationId, owner.id);
    const ids = devices.map((device) => device.id);
    const none = { devices: 0, invites: 0 };
    if (reactivated && ids.length && !choice)
      return yield* Effect.fail(
        new BootstrapRefused(
          `The owner ${owner.displayName} has ${ids.length} device credential(s) that would sign in again. Rerun with --revoke-devices to revoke them, or --keep-devices to let them sign in.`,
        ),
      );
    if (choice !== "revoke")
      return {
        ids,
        kept: reactivated && choice === "keep" ? ids.length : 0,
        revoked: 0,
        cascade: none,
      };
    const cascade = yield* revokeDevicesWith(
      edits,
      {
        organisationId: owner.organisationId,
        memberId: null,
        audit: (fields) => edits.audit([hostAudit(owner.organisationId, fields)]),
      },
      devices,
      () => "Revoked the owner's device credential on the API host.",
      now,
    );
    return { ids, kept: 0, revoked: ids.length, cascade };
  });

/**
 * Creates a pairing organisation and its first owner, an administrator who signs in only with
 * paired devices, or finds them again, and issues one invite that pairs a device of the owner.
 * Earlier pending invites of the owner are revoked, so only the newest one works; with `devices`
 * `revoke`, so are the owner's device credentials. With `reactivate`, a deactivated owner is
 * restored; if they have devices that were never revoked, `devices` must say what becomes of them.
 * Run from the root-only command on the API host, in one transaction.
 */
export const bootstrapOwnerWith = (edits: OwnerBootstrapEdits, request: OwnerBootstrap) =>
  Effect.gen(function* () {
    const organisation = yield* ensureOrganisationWith(edits, request.externalOrganisation);
    const organisationId = organisation.id;
    const {
      owner,
      registered,
      reactivated: ownerReactivated,
    } = yield* ensureOwnerWith(edits, organisationId, { ...request, command: "auth:owner" });
    const ownerId = owner.id;

    // The database's clock, which redemption judges expiry by: with this process's, a host
    // clock ahead of it would skip revoking a pending invite that redemption still accepts.
    const now = yield* edits.now(organisationId);
    const devices = yield* settleDevices(edits, owner, ownerReactivated, request.devices, now);

    const { invite, token, revokedInvites } = yield* issueInviteWith(edits, {
      organisationId,
      userId: ownerId,
      lifetime: request.lifetime,
      now,
    });
    yield* edits.audit([
      ...(registered ? [hostAudit(organisationId, registered)] : []),
      ...(ownerReactivated
        ? [
            hostAudit(organisationId, {
              action: "memberReactivated",
              entityType: "Member",
              entityId: ownerId,
              summary: "Reactivated the organisation's owner on the API host.",
              changes: {
                active: true,
                devices: devices.ids.length ? (devices.kept ? "kept" : "revoked") : "none",
                deviceCount: devices.ids.length,
                deviceCredentialIds: devices.ids,
              },
            }),
          ]
        : []),
      ...revokedInvites.map((row) => hostAudit(organisationId, inviteReplaced(row.id, ownerId))),
      hostAudit(
        organisationId,
        inviteCreated(invite, ownerId, "Issued a pairing invite for the owner on the API host."),
      ),
    ]);
    return {
      organisationId,
      organisationCreated: organisation.created,
      owner: { id: ownerId, displayName: owner.displayName, username: owner.username },
      ownerCreated: Boolean(registered),
      ownerReactivated,
      invite: { id: invite.id, token, expiresAt: invite.expiresAt },
      revokedInvites: revokedInvites.length,
      revokedDevices: devices.revoked,
      keptDevices: devices.kept,
      /** What the owner's revoked devices had issued, revoked with them. */
      cascade: devices.cascade,
    };
  });
