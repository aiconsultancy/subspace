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
