import { and, asc, eq, gt, isNotNull, isNull, or } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { HeadscaleScan } from "./contract";

export function candidateQueries({
  pairingInvites,
  users,
  agentCredentials,
}: {
  readonly pairingInvites: typeof postgres.pairingInvites | typeof sqlite.pairingInvites;
  readonly users: typeof postgres.users | typeof sqlite.users;
  readonly agentCredentials: typeof postgres.agentCredentials | typeof sqlite.agentCredentials;
}) {
  return {
    memberJoin: and(
      eq(users.id, pairingInvites.userId),
      eq(users.organisationId, pairingInvites.organisationId),
    ),
    deviceJoin: eq(agentCredentials.pairingInviteId, pairingInvites.id),
    scope: ({
      organisationId,
      coordinator,
      after,
    }: Pick<HeadscaleScan, "organisationId" | "coordinator" | "after">) =>
      and(
        eq(pairingInvites.organisationId, organisationId),
        eq(pairingInvites.headscaleCoordinator, coordinator),
        isNotNull(pairingInvites.headscaleKeyId),
        isNull(pairingInvites.headscaleRemovedAt),
        after ? gt(pairingInvites.id, after) : undefined,
        or(
          isNotNull(agentCredentials.revokedAt),
          isNotNull(pairingInvites.revokedAt),
          isNull(pairingInvites.redeemedAt),
        ),
      ),
    order: asc(pairingInvites.id),
  };
}
