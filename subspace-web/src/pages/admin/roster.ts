/**
 * The access rule, as the administration pages apply it. Pure functions
 * only: the initiative tree, what each person reaches, the rows of an
 * initiative's access table, the write a role choice needs and the
 * sentences that describe it.
 *
 * The rule: owning an initiative makes someone a contributor there and in
 * every sub-initiative, whatever the memberships say. Otherwise the nearest
 * membership wins, walking up from the initiative to the top.
 */
import {
  compareNames,
  roleNames,
  sortByName,
} from "@/integrations/identity/identity.ts";
import {
  problemMessage,
  splitFieldErrors,
  writeProblem,
} from "@/lib/api/messages.ts";

import type {
  InitiativeName,
  MembershipRole,
  PersonRow,
  Roster,
  RosterMember,
} from "@/integrations/admin/types.ts";
import type { ApiError } from "@/lib/api/errors.ts";

/** An initiative with its sub-initiatives. */
export interface InitiativeNode<T extends InitiativeName = InitiativeName> {
  readonly initiative: T;
  readonly children: readonly InitiativeNode<T>[];
}

/** The parts of a roster the access rule reads. */
export type RosterShape = Pick<Roster, "ownerId" | "members">;

/** An initiative above the one shown, with its roster. */
export interface AncestorRoster {
  readonly initiative: InitiativeName;
  readonly roster: RosterShape;
}

/** What a person can reach: a membership role, or ownership. */
export type AccessRole = MembershipRole | "owner";

export const roleLabels: Readonly<Record<AccessRole, string>> = {
  ...roleNames,
  owner: `${roleNames.owner} (contributor)`,
};

export const membershipRoles: readonly MembershipRole[] = [
  "viewer",
  "contributor",
];

export const roleHelp: Readonly<Record<MembershipRole, string>> = {
  viewer: "Reads issues, trackers, projects and decisions.",
  contributor:
    "Also changes issues, comments and answers decisions they are asked to approve.",
};

/**
 * Initiatives as a tree: top-level ones by name, each with its
 * sub-initiatives by name. One whose parent is not listed sits at the top.
 */
export function initiativeTree<T extends InitiativeName>(
  items: readonly T[],
): InitiativeNode<T>[] {
  const ids = new Set(items.map((item) => item.id));
  const children = new Map<string | null, T[]>();

  for (const item of items) {
    const parent =
      item.parentId !== null &&
      item.parentId !== item.id &&
      ids.has(item.parentId)
        ? item.parentId
        : null;

    children.set(parent, [...(children.get(parent) ?? []), item]);
  }

  const build = (
    parent: string | null,
    seen: ReadonlySet<string>,
  ): InitiativeNode<T>[] =>
    sortByName(
      (children.get(parent) ?? []).filter((item) => !seen.has(item.id)),
    ).map((initiative) => ({
      initiative,
      children: build(initiative.id, new Set([...seen, initiative.id])),
    }));

  return build(null, new Set());
}

/** The tree in reading order: each initiative, then its sub-initiatives. */
export function treeOrder<T extends InitiativeName>(
  nodes: readonly InitiativeNode<T>[],
): T[] {
  return nodes.flatMap((node) => [
    node.initiative,
    ...treeOrder(node.children),
  ]);
}

/** The initiative and those above it, nearest first. */
export function initiativeChain<T extends InitiativeName>(
  initiativeId: string,
  items: readonly T[],
): T[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const chain: T[] = [];
  let current = byId.get(initiativeId);

  while (current !== undefined && !chain.includes(current)) {
    chain.push(current);
    current =
      current.parentId === null ? undefined : byId.get(current.parentId);
  }

  return chain;
}

/** One initiative a person reaches, for the People table and the export. */
export interface AccessLine {
  readonly initiativeId: string;
  readonly initiativeName: string;
  readonly role: AccessRole;
  /** Where the role comes from; null when it is set on this initiative. */
  readonly from: InitiativeName | null;
  /** A membership set here that ownership overrides. */
  readonly overridden: MembershipRole | null;
}

/**
 * Every initiative a person reaches, sub-initiatives included, in tree
 * order. Memberships and ownerships in initiatives missing from the list
 * come last, as "Another initiative".
 */
export function accessLines(
  person: PersonRow,
  initiatives: readonly InitiativeName[],
): AccessLine[] {
  const owned = new Set<string>(person.ownedInitiativeIds);

  const roles = new Map(
    (person.initiativeMemberships ?? []).map(
      (membership) => [membership.initiativeId, membership.role] as const,
    ),
  );

  const lines: AccessLine[] = [];

  for (const initiative of treeOrder(initiativeTree(initiatives))) {
    const chain = initiativeChain(initiative.id, initiatives);
    const owner = chain.find((item) => owned.has(item.id));
    const member = chain.find((item) => roles.has(item.id));
    const source = owner ?? member;

    if (source === undefined) continue;

    lines.push({
      initiativeId: initiative.id,
      initiativeName: initiative.name,
      role: owner === undefined ? (roles.get(source.id) ?? "viewer") : "owner",
      from: source.id === initiative.id ? null : source,
      overridden:
        owner === undefined ? null : (roles.get(initiative.id) ?? null),
    });
  }

  const listed = new Set(initiatives.map((item) => item.id));

  for (const id of new Set([...owned, ...roles.keys()])) {
    if (listed.has(id)) continue;

    const ownsIt = owned.has(id);

    lines.push({
      initiativeId: id,
      initiativeName: "Another initiative",
      role: ownsIt ? "owner" : (roles.get(id) ?? "viewer"),
      from: null,
      overridden: ownsIt ? (roles.get(id) ?? null) : null,
    });
  }

  return lines;
}

/** "Platform launch: Viewer", "Payments: Owner (contributor), from Platform launch". */
export function describeAccessLine(line: AccessLine) {
  const from = line.from === null ? "" : `, from ${line.from.name}`;

  const overridden =
    line.overridden === null
      ? ""
      : ` (${roleLabels[line.overridden]} set here doesn’t apply)`;

  return `${line.initiativeName}: ${roleLabels[line.role]}${from}${overridden}`;
}

/** A role reached through a membership above, and where it is set. */
export interface InheritedRole {
  readonly role: MembershipRole;
  readonly from: InitiativeName;
}

/** Someone who reaches an initiative through a membership above it. */
export interface InheritedMember extends InheritedRole {
  readonly userId: string;
  readonly displayName: string;
}

/** The nearest membership above, which a role set here replaces. */
export function replacedRole(
  userId: string,
  ancestors: readonly AncestorRoster[],
): InheritedRole | null {
  for (const { initiative, roster } of ancestors) {
    const member = roster.members.find((item) => item.userId === userId);

    if (member) return { role: member.role, from: initiative };
  }

  return null;
}

/** The initiative above that the person owns, if any. */
export function ownedAbove(
  userId: string,
  ancestors: readonly AncestorRoster[],
): InitiativeName | null {
  return (
    ancestors.find((item) => item.roster.ownerId === userId)?.initiative ?? null
  );
}

/** A contributor because they own this initiative (`from` null) or one above. */
export interface OwnerRow {
  readonly userId: string;
  readonly from: InitiativeName | null;
  /** A membership set here, which does not apply. */
  readonly member: RosterMember | null;
}

/** A role set here, and the role from above it replaces. */
export interface MemberRow {
  readonly member: RosterMember;
  readonly replaces: InheritedRole | null;
}

/** Everyone an initiative's access table lists, apart from its own owner. */
export interface AccessRows {
  /** Owners of initiatives above, nearest first; then this owner if a membership is set here. */
  readonly owners: readonly OwnerRow[];
  /** Roles set here, by name. */
  readonly members: readonly MemberRow[];
  /** People who reach it through a membership above, by name. */
  readonly inherited: readonly InheritedMember[];
}

/** The rows of an initiative's access table, by the access rule. */
export function accessRows(
  here: RosterShape,
  ancestors: readonly AncestorRoster[],
): AccessRows {
  const aboveOwners = new Map<string, InitiativeName>();

  for (const { initiative, roster } of ancestors)
    if (!aboveOwners.has(roster.ownerId))
      aboveOwners.set(roster.ownerId, initiative);

  const setHere = new Map(
    here.members.map((member) => [member.userId, member] as const),
  );

  const owners: OwnerRow[] = [...aboveOwners].map(([userId, from]) => ({
    userId,
    from,
    member: setHere.get(userId) ?? null,
  }));

  const ownHere = setHere.get(here.ownerId);

  if (ownHere !== undefined && !aboveOwners.has(here.ownerId))
    owners.push({ userId: here.ownerId, from: null, member: ownHere });

  const members = here.members
    .filter(
      (member) =>
        member.userId !== here.ownerId && !aboveOwners.has(member.userId),
    )
    .map((member) => ({
      member,
      replaces: replacedRole(member.userId, ancestors),
    }))
    .toSorted((a, b) =>
      compareNames(a.member.displayName, b.member.displayName),
    );

  const excluded = new Set([
    here.ownerId,
    ...aboveOwners.keys(),
    ...setHere.keys(),
  ]);

  const inherited: InheritedMember[] = [];

  for (const { initiative, roster } of ancestors)
    for (const member of roster.members) {
      if (excluded.has(member.userId)) continue;

      excluded.add(member.userId);
      inherited.push({ ...member, from: initiative });
    }

  return {
    owners,
    members,
    inherited: inherited.toSorted((a, b) =>
      compareNames(a.displayName, b.displayName),
    ),
  };
}

/**
 * People who signed in but reach nothing: no membership and no owned
 * initiative. Known administrators and people dismissed on this device are
 * left out.
 */
export function awaitingAccess(
  rows: readonly PersonRow[],
  adminIds: ReadonlySet<string>,
  dismissed: ReadonlySet<string>,
) {
  return rows.filter(
    (row) =>
      row.kind === "human" &&
      Array.isArray(row.initiativeMemberships) &&
      row.initiativeMemberships.length === 0 &&
      (row.projectMemberships ?? []).length === 0 &&
      (row.ownedInitiativeIds ?? []).length === 0 &&
      !adminIds.has(row.id) &&
      !dismissed.has(row.id),
  );
}

/** The write a role choice needs, given the roster as last read. */
export type RosterPlan =
  | { readonly kind: "none" }
  | { readonly kind: "owner" }
  | {
      readonly kind: "set";
      readonly role: MembershipRole;
      readonly previous: MembershipRole | null;
    }
  | { readonly kind: "remove"; readonly previous: MembershipRole };

/** `role: null` removes the role set here. Owners are never planned. */
export function planRoleChange(
  roster: RosterShape,
  userId: string,
  role: MembershipRole | null,
): RosterPlan {
  if (roster.ownerId === userId) return { kind: "owner" };

  const previous =
    roster.members.find((member) => member.userId === userId)?.role ?? null;

  if (previous === role) return { kind: "none" };

  if (role === null)
    return previous === null ? { kind: "none" } : { kind: "remove", previous };

  return { kind: "set", role, previous };
}

function lower(role: MembershipRole) {
  return roleLabels[role].toLocaleLowerCase("en-GB");
}

/**
 * The sentence after a roster write. `inherited` is the role the person
 * keeps through a membership above when none is set here.
 */
export function describeRosterChange(
  person: string,
  initiative: string,
  plan: RosterPlan,
  inherited: InheritedRole | null = null,
) {
  switch (plan.kind) {
    case "set": {
      if (plan.previous !== null)
        return `${person} is now a ${lower(plan.role)} in ${initiative}.`;

      if (inherited !== null)
        return `${person} is now a ${lower(plan.role)} in ${initiative}, set here.`;

      return plan.role === "viewer"
        ? `${person} can now view ${initiative}.`
        : `${person} can now contribute to ${initiative}.`;
    }

    case "remove": {
      return inherited === null
        ? `${person} no longer has access to ${initiative}.`
        : `${person} is now a ${lower(inherited.role)} in ${initiative}, from ${inherited.from.name}.`;
    }

    case "owner": {
      return `${person} owns ${initiative}, so their access is not changed here.`;
    }

    case "none": {
      return `${person} already has that access to ${initiative}.`;
    }
  }
}

/** The warning before replacing a role that is already set. */
export function describeRoleReplacement(
  person: string,
  initiative: string,
  previous: MembershipRole,
  next: MembershipRole,
) {
  return `${person} is already a ${lower(previous)} in ${initiative}. Choose Change role to make them a ${lower(next)}.`;
}

/**
 * The membership changed after the person was asked to confirm a role
 * change, so they are asked again with what it is now.
 */
export function describeChangedMembership(
  person: string,
  initiative: string,
  previous: MembershipRole | null,
  next: MembershipRole,
) {
  const now =
    previous === null
      ? `${person} no longer has access to ${initiative}.`
      : `${person} is now a ${lower(previous)} in ${initiative}.`;

  return `Someone else changed this access meanwhile. ${now} Choose Change role to make them a ${lower(next)}.`;
}

/** A write met a newer roster. */
export const staleRoster =
  "Someone else changed this initiative’s access while you were working. The latest members are shown: check them and try again.";

/** A roster read kept meeting changes, so nothing is shown to check. */
export const busyRoster =
  "This initiative’s access kept changing while it was read. Try again in a moment.";

/**
 * Why a roster write failed: a conflict means the roster moved on, and a
 * 422 gives the API's summary (its field messages go beside the fields).
 */
export function rosterWriteProblem(error: ApiError) {
  if (error.kind === "versionConflict") return staleRoster;

  return error.kind === "invalid"
    ? problemMessage(error, "initiative")
    : writeProblem(error, "initiative");
}

/** A failed grant: a message for the person or the role field, if any. */
export function grantFieldErrors(error: ApiError) {
  return splitFieldErrors(error, { userId: "person", role: "role" }).fields;
}

/** Why a roster read failed: a conflict here means it kept changing. */
export function describeRosterReadProblem(error: ApiError) {
  return error.kind === "versionConflict"
    ? busyRoster
    : rosterWriteProblem(error);
}

/** The text an administrator's access reads in the table and the export. */
export function administratorAccess(person: PersonRow) {
  return person.isAdminForAllSignIns === false
    ? "every initiative with Entra sign-in"
    : "every initiative";
}

function csvCell(value: string) {
  // A leading formula character would run in a spreadsheet: neutralise it.
  const safe = /^[=+\-@\t\r]/u.test(value) ? `'${value}` : value;

  return /[",\n\r]/u.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/**
 * The People export: Name, Username, Email, Access and Last active, one
 * row per person, CRLF line ends. The API does not say when someone first
 * signed in, so that column is not exported.
 */
export function peopleCsv(
  rows: readonly PersonRow[],
  initiatives: readonly InitiativeName[],
  adminIds: ReadonlySet<string>,
) {
  const header = ["Name", "Username", "Email", "Access", "Last active"];

  const lines = rows.map((row) => {
    const admin = adminIds.has(row.id);
    const access = admin ? [`Administrator (${administratorAccess(row)})`] : [];

    if (!admin || row.isAdminForAllSignIns === false) {
      access.push(
        ...accessLines(row, initiatives).map((line) =>
          describeAccessLine(line),
        ),
      );
    }

    return [
      row.displayName,
      row.username ?? "",
      row.email ?? "",
      access.join("; "),
      row.lastActiveAt ?? "",
    ];
  });

  return `${[header, ...lines].map((line) => line.map((cell) => csvCell(cell)).join(",")).join("\r\n")}\r\n`;
}

/** The export's file name for a day: `subspace-people-2026-12-04.csv`. */
export function peopleCsvName(now: Date) {
  const day = [
    String(now.getFullYear()),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ].join("-");

  return `subspace-people-${day}.csv`;
}
