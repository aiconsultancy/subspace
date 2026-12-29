import { isAdministrator, type Member } from "./identity";
import { type InitiativeMemberRole } from "./initiative-contract";

type Role = typeof InitiativeMemberRole.Type;
type Caller = Pick<Member, "id" | "role" | "agentRank" | "agentFleetId">;

export type InitiativeScopeNode = {
  id: string;
  parentId: string | null;
  ownerId: string;
  fleetId: string | null;
  fleetIds?: readonly string[];
  archived: boolean;
};

/** Direct assignments, with the primary fleet first for single-recipient features. */
export const directFleetIds = ({
  fleetId,
  fleetIds,
}: Pick<InitiativeScopeNode, "fleetId" | "fleetIds">) => [
  ...new Set([...(fleetId ? [fleetId] : []), ...(fleetIds ?? [])]),
];

type InitiativeGrant = {
  role: Role | "owner" | null;
  source: "direct" | "inherited" | "owner" | "fleet" | "organisationAdmin" | "organisation";
  fromInitiativeId: string | null;
};

export const maxInitiativeDepth = 5;

/** Start at the target, walking towards the root. Corrupt placements cannot grant access. */
export function initiativeLineage(id: string, rows: ReadonlyMap<string, InitiativeScopeNode>) {
  const branch: InitiativeScopeNode[] = [];
  let row = rows.get(id);
  while (row && branch.length < maxInitiativeDepth) {
    branch.push(row);
    if (!row.parentId) return branch;
    row = rows.get(row.parentId);
  }
  return [];
}

function grantForBranch(
  branch: readonly InitiativeScopeNode[],
  caller: Caller,
  memberships: ReadonlyMap<string, Role>,
): InitiativeGrant | null {
  for (const [depth, row] of branch.entries()) {
    if (!caller.agentRank && row.ownerId === caller.id) {
      return {
        role: depth === 0 ? "owner" : "contributor",
        source: depth === 0 ? "owner" : "inherited",
        fromInitiativeId: row.id,
      };
    }
    const role = memberships.get(row.id);
    if (role)
      return {
        role,
        source: depth === 0 ? "direct" : "inherited",
        fromInitiativeId: row.id,
      };
  }
  const fleet = branch.find((row) => directFleetIds(row).length > 0);
  if (
    fleet &&
    caller.agentRank &&
    caller.agentFleetId &&
    directFleetIds(fleet).includes(caller.agentFleetId)
  ) {
    return { role: "contributor", source: "fleet", fromInitiativeId: fleet.id };
  }
  return null;
}

export function initiativeAccess(
  rows: ReadonlyMap<string, InitiativeScopeNode>,
  caller: Caller,
  memberships: ReadonlyMap<string, Role>,
  mode: "organisation" | "scoped",
) {
  const admin = isAdministrator(caller);
  const scopes = new Map<string, InitiativeGrant & { archived: boolean }>();
  for (const id of rows.keys()) {
    const branch = initiativeLineage(id, rows);
    if (branch.length === 0) continue;
    const directOwner = mode === "scoped" && !caller.agentRank && branch[0]?.ownerId === caller.id;
    const grant = directOwner
      ? { role: "owner" as const, source: "owner" as const, fromInitiativeId: id }
      : mode === "organisation" || admin
        ? {
            role: null,
            source: admin ? ("organisationAdmin" as const) : ("organisation" as const),
            fromInitiativeId: null,
          }
        : grantForBranch(branch, caller, memberships);
    if (grant) scopes.set(id, { ...grant, archived: branch.some((row) => row.archived) });
  }
  return scopes;
}
