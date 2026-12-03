import { and, asc, desc, eq } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import { column } from "../../db/column";

/** The invite provenance projection, using native columns for dates and the nested device. */
export function deviceRecordQuery<
  C extends typeof postgres.agentCredentials | typeof sqlite.agentCredentials,
  I extends typeof postgres.pairingInvites | typeof sqlite.pairingInvites,
>(device: C, invites: I) {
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
