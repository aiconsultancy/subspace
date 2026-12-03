import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import { column } from "../../db/column";

type Devices = typeof postgres.agentCredentials | typeof sqlite.agentCredentials;
type Invites = typeof postgres.pairingInvites | typeof sqlite.pairingInvites;

/** The invite provenance projection, using native columns for dates and the nested device. */
export function deviceRecordQuery<C extends Devices, I extends Invites>(device: C, invites: I) {
  return {
    fields: {
      device,
      invitedByUserId: column(invites, "createdById"),
      invitedByDeviceId: column(invites, "createdByCredentialId"),
      headscaleKeyId: column(invites, "headscaleKeyId"),
      headscaleRemovedAt: column(invites, "headscaleRemovedAt"),
    },
    inviteJoin: eq(device.pairingInviteId, invites.id),
    owner: (organisationId: string, userId: string) =>
      and(eq(device.organisationId, organisationId), eq(device.userId, userId)),
    id: (credentialId: string) => eq(device.id, credentialId),
    order: [desc(device.createdAt), asc(device.id)],
  };
}

/** Cascade by issuing credential; expired but unused invites are still withdrawn. */
export function deviceCascadeQueries<C extends Devices, I extends Invites>(device: C, invites: I) {
  const issuedBy = (org: string, issuers: readonly string[]) =>
    and(eq(invites.organisationId, org), inArray(invites.createdByCredentialId, issuers));
  return {
    issuedBy,
    revokeInvites: (org: string, issuers: readonly string[]) =>
      and(issuedBy(org, issuers), isNull(invites.redeemedAt), isNull(invites.revokedAt)),
    inviteFields: {
      id: column(invites, "id"),
      userId: column(invites, "userId"),
      issuingDeviceId: column(invites, "createdByCredentialId"),
    },
    pairedFields: {
      id: column(device, "id"),
      revokedAt: column(device, "revokedAt"),
      issuingDeviceId: column(invites, "createdByCredentialId"),
    },
    revokedFields: {
      userId: column(device, "userId"),
      fingerprint: column(device, "fingerprint"),
    },
    revokeNamed: (org: string, ids: readonly string[], actorId: string | null, now: Date) => sql`
      update ${device} set ${sql.identifier(device.revokedAt.name)} = ${sql.param(now, device.revokedAt)},
        ${sql.identifier(device.revokedById.name)} = ${sql.param(actorId, device.revokedById)}
      where ${and(eq(device.organisationId, org), inArray(device.id, ids))}
    `,
  };
}
