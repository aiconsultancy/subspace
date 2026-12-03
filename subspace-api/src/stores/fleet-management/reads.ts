import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { effectiveRole, type Member, otherSignInRoleSource } from "../../identity";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;
export type ManagementReads = {
  readonly fleetExists: (organisationId: string, fleetId: string) => Query<boolean>;
  readonly pairedMember: (
    fleetId: string,
    deviceId: string,
  ) => Query<Pick<Member, "role" | "tokenRole" | "agentRank"> | undefined>;
};

export function canManageFleet(
  reads: ManagementReads,
  policy: { readonly entraAdminRole: string | null },
  fleetId: string,
  deviceId: string,
) {
  return Effect.map(
    reads.pairedMember(fleetId, deviceId),
    (member) => !!member && effectiveRole(member, otherSignInRoleSource(policy)) === "admin",
  );
}
