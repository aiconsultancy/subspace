/**
 * The signed-in person as the app uses it: `/me`, their initiatives, and
 * whether they wait for access. Pure functions; the query is in
 * `queries.ts`.
 */
import type { InitiativeAccess, Me, MemberInitiative } from "./types.ts";

/** The feature flag of the initiative access contract. */
export const accessContractFeature = "initiativeMembershipRoles";

export interface Identity {
  readonly me: Me;
  /** The person's initiatives, sorted by name. */
  readonly initiatives: readonly MemberInitiative[];
  /** Waiting for an administrator to add them to an initiative. Never true for administrators. */
  readonly waiting: boolean;
  /** The API has the access contract: initiative roles and the access view. */
  readonly contractSupported: boolean;
}

const nameCollator = new Intl.Collator("en-GB", { sensitivity: "base" });

/** Compares two names the way every list in the app sorts them (British English, ignoring case and accents). */
export function compareNames(a: string, b: string) {
  return nameCollator.compare(a, b);
}

/** Sorts things by their `name` with `compareNames`, as the rail lists initiatives. */
export function sortByName<T extends { readonly name: string }>(
  items: readonly T[],
) {
  return items.toSorted((a, b) => compareNames(a.name, b.name));
}

/** Builds the identity from `/me` and the initiative list (null when refused). */
export function identityFrom(
  me: Me,
  initiatives: readonly MemberInitiative[] | null,
): Identity {
  const waiting =
    !me.isAdmin &&
    (me.accessStatus === "waitingForInitiative" || initiatives === null);

  return {
    me,
    initiatives: waiting ? [] : sortByName(initiatives ?? []),
    waiting,
    contractSupported: me.features.includes(accessContractFeature),
  };
}

/**
 * An API call answered "initiative access required": the person waits,
 * unless they are an administrator.
 */
export function withAccessRequired(identity: Identity): Identity {
  if (identity.me.isAdmin || identity.waiting) return identity;

  return { ...identity, initiatives: [], waiting: true };
}

/** The name of each initiative role, as every page shows it. */
export const roleNames = {
  viewer: "Viewer",
  contributor: "Contributor",
  owner: "Owner",
} as const;

/**
 * The role line under the person's name: "Administrator", "Awaiting
 * access", "Contributor · Mobile client, Platform launch", "Member ·
 * Platform launch", "Member" or "Member · 3 initiatives".
 */
export function describeRole(identity: Identity) {
  if (identity.me.isAdmin) return "Administrator";

  if (identity.waiting) return "Awaiting access";

  const { initiatives } = identity;

  const roles = initiatives.flatMap((initiative) =>
    initiative.access?.role ? [initiative.access.role] : [],
  );

  const [first] = roles;

  if (first === undefined) {
    const [only] = initiatives;

    return initiatives.length === 1 && only
      ? `Member · ${only.name}`
      : "Member";
  }

  if (
    roles.length === initiatives.length &&
    roles.every((role) => role === first)
  )
    return `${roleNames[first]} · ${initiatives.map((initiative) => initiative.name).join(", ")}`;

  return `Member · ${initiatives.length} initiatives`;
}

const organisationAccess: InitiativeAccess = {
  role: null,
  source: "organisation",
  fromInitiativeId: null,
  canEditWork: true,
  canManageSettings: false,
  canManageMembers: false,
  canTransferOwnership: false,
};

const adminAccess: InitiativeAccess = {
  role: null,
  source: "organisationAdmin",
  fromInitiativeId: null,
  canEditWork: true,
  canManageSettings: true,
  canManageMembers: true,
  canTransferOwnership: true,
};

/**
 * What the person may do in an initiative. Administrators may do
 * everything; in organisation mode (or before the access contract) members
 * may edit work everywhere; in scoped mode it is the initiative's own
 * access, or null when they are not a member.
 */
export function accessFor(
  identity: Identity,
  initiativeId: string | null,
): InitiativeAccess | null {
  if (identity.me.isAdmin) return adminAccess;

  if (identity.waiting) return null;

  const initiative = identity.initiatives.find(
    (item) => item.id === initiativeId,
  );

  if (identity.me.initiativeAccessMode === "organisation")
    return initiative?.access ?? organisationAccess;

  return initiative?.access ?? null;
}

/** The name to show for the person: identity, then account, then "Signed in". */
export function displayNameOf(
  identity: Identity | undefined,
  accountName: string | null | undefined,
) {
  const name = identity?.me.displayName.trim() ?? "";

  if (name !== "") return name;

  const fallback = accountName?.trim() ?? "";

  return fallback === "" ? "Signed in" : fallback;
}
