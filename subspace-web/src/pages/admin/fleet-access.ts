import { isApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type {
  FleetAccessUpdate,
  FleetGrant,
} from "@/integrations/fleets/types.ts";
import type { ApiError } from "@/lib/api/errors.ts";

export type GrantDraft = Required<FleetAccessUpdate>;

export const allMembers = "all";

const inactivePerson = "An active person in this organisation was not found.";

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

/** The grant as it is saved, to change against the version read. */
export function savedGrant(
  grant: Omit<GrantDraft, "version"> | undefined,
  version: number,
): GrantDraft {
  return {
    version,
    role: grant?.role ?? null,
    officerCode: grant?.officerCode ?? false,
    pairing: grant?.pairing ?? false,
    providers: grant?.providers ?? false,
  };
}

/** The most the reader may give: nobody raises their own access. */
export function grantLimit(
  subject: string,
  self: boolean,
  saved: GrantDraft,
): GrantDraft {
  if (self) return saved;

  const one = subject !== allMembers;

  return {
    version: saved.version,
    role: one ? "fleetAdmin" : "observer",
    officerCode: one,
    pairing: one,
    providers: one,
  };
}

/** The draft with another role: permissions that one role dropped come back. */
export function withRole(
  draft: GrantDraft,
  saved: GrantDraft,
  role: GrantDraft["role"],
): GrantDraft {
  if (role === saved.role) return saved;

  const keep = eligibleForOptions(role);
  const from = eligibleForOptions(draft.role) ? draft : saved;

  return {
    ...draft,
    role,
    officerCode: keep && from.officerCode,
    pairing: keep && from.pairing,
    providers: keep && from.providers,
  };
}

/** What a change takes away besides the role, as a sentence. */
export function grantLoss(saved: GrantDraft, draft: GrantDraft) {
  const pairing = saved.pairing && !draft.pairing;

  const lost = [
    saved.officerCode && !draft.officerCode && "OfficerCode",
    pairing && "pairing",
    saved.providers && !draft.providers && "provider management",
  ].filter((item) => item !== false);

  if (lost.length === 0) return "";

  return `This takes away ${new Intl.ListFormat("en-GB").format(lost)}${pairing ? ", and deletes existing pairings" : ""}.`;
}

/** Why a grant was refused. Only the words of a 404 say what was not found. */
export function grantProblem(error: ApiError, name: string) {
  if (error.kind === "versionConflict")
    return "Someone else changed this fleet’s access while you were working. Check it and try again.";

  const detail = error.problem?.detail ?? "";

  if (detail === inactivePerson)
    return `${name} is no longer active in the organisation.`;

  return error.kind === "notFound" && !["", "Fleet not found."].includes(detail)
    ? detail
    : writeProblem(error, "fleet");
}

/** The reader may no longer read the fleet's access. */
export function fleetAccessLost(error: Error | null) {
  return isApiError(error, "forbidden") || isApiError(error, "notFound");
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
