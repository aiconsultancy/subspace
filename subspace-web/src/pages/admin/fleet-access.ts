import type {
  FleetAccessUpdate,
  FleetGrant,
} from "@/integrations/fleets/types.ts";

export type GrantDraft = Required<FleetAccessUpdate>;

export const allMembers = "all";

export const fleetRoleOrder = {
  observer: 1,
  admiral: 2,
  fleetAdmin: 3,
} as const;

export const fleetRoleLabels = {
  observer: "Observer",
  admiral: "Admiral",
  fleetAdmin: "Fleet administrator",
} as const satisfies Record<FleetGrant["role"], string>;

export const fleetRoleHelp = {
  observer: "Read Stargate and AgentsView through the fleet’s managed sites.",
  admiral:
    "Read managed fleet sites. OfficerCode, pairing and provider management require separate grants.",
  fleetAdmin: "Use Admiral permissions and manage fleet grants.",
} as const satisfies Record<FleetGrant["role"], string>;

export function eligibleForOptions(role: FleetAccessUpdate["role"]) {
  return role === "admiral" || role === "fleetAdmin";
}

export function readFleetRole(value: string) {
  return value === "observer" || value === "admiral" || value === "fleetAdmin"
    ? value
    : null;
}

export function grantSummary(grant: Omit<GrantDraft, "version"> | undefined) {
  if (!grant?.role) return "No direct grant";

  return [
    fleetRoleLabels[grant.role],
    grant.officerCode && "OfficerCode",
    grant.pairing && "Pairing",
    grant.providers && "Provider management",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** True when saving the draft would change nothing. */
export function sameGrant(
  draft: GrantDraft,
  grant: Omit<GrantDraft, "version"> | undefined,
) {
  return (
    draft.role === (grant?.role ?? null) &&
    draft.officerCode === (grant?.officerCode ?? false) &&
    draft.pairing === (grant?.pairing ?? false) &&
    draft.providers === (grant?.providers ?? false)
  );
}

export function withinGrantLimit(draft: GrantDraft, maximum: GrantDraft) {
  return (
    draft.role === null ||
    (maximum.role !== null &&
      fleetRoleOrder[draft.role] <= fleetRoleOrder[maximum.role] &&
      (!draft.officerCode || maximum.officerCode) &&
      (!draft.pairing || maximum.pairing) &&
      (!draft.providers || maximum.providers))
  );
}
