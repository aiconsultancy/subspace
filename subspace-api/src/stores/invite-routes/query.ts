import { and, desc, eq, type SQL } from "drizzle-orm";
import { column } from "../../db/column";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import { pendingInvite } from "../pairing-invite-ops/query";

type Tables = Pick<
  typeof postgres | typeof sqlite,
  "pairingInvites" | "agentCredentials" | "users"
>;

export function inviteRouteQueries<S extends Tables>(schema: S, now: SQL) {
  const invites = column(schema, "pairingInvites");
  const devices = column(schema, "agentCredentials");
  const users = column(schema, "users");
  const organisation = (id: string) => eq(invites.organisationId, id);
  const pending = pendingInvite(invites, now);
  return {
    byId: (org: string, id: string) => and(organisation(org), eq(invites.id, id)),
    network: (org: string, coordinator: string, keyId: string) =>
      and(
        organisation(org),
        eq(invites.headscaleCoordinator, coordinator),
        eq(invites.headscaleKeyId, keyId),
      ),
    pending,
    list: (org: string) => and(organisation(org), pending),
    own: (org: string, id: string, userId: string) =>
      and(
        organisation(org),
        eq(invites.id, id),
        eq(invites.userId, userId),
        eq(invites.createdById, userId),
      ),
    redeemedDevice: (org: string, inviteId: string) =>
      and(eq(devices.organisationId, org), eq(devices.pairingInviteId, inviteId)),
    fields: {
      invite: invites,
      device: { id: column(devices, "id"), revokedAt: column(devices, "revokedAt") },
      redeemedDevice: { id: column(devices, "id"), label: column(devices, "label") },
      issuer: {
        id: column(users, "id"),
        active: column(users, "active"),
        agentRank: column(users, "agentRank"),
        role: column(users, "role"),
        tokenRole: column(users, "tokenRole"),
      },
    },
    deviceJoin: and(
      eq(devices.organisationId, invites.organisationId),
      eq(devices.id, invites.createdByCredentialId),
    ),
    issuerJoin: and(
      eq(users.organisationId, invites.organisationId),
      eq(users.id, invites.createdById),
    ),
    order: [desc(invites.createdAt), desc(invites.id)],
  };
}
