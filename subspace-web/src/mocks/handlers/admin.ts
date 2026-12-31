/**
 * Initiatives and who may reach them: `GET /initiatives` (every initiative
 * the persona reaches, with its owner, path and roll-up), the rosters with
 * their versioned writes, and the rows of the access view of `GET /users`
 * (served by `people.ts`, which owns that route). Rosters live in memory,
 * so writes show up on the next read and in the People view;
 * `resetMockState` puts them back.
 */
import { HttpResponse, http } from "msw";

import { compareNames } from "@/integrations/identity/identity.ts";
import { isRecord } from "@/lib/is-record.ts";
import { initiativeTree as fixtureTree } from "@/mocks/fixtures/initiatives-tree.ts";
import { everyone } from "@/mocks/fixtures/people.ts";
import { mockRoute, pageResponse, paginate, problem } from "@/mocks/http.ts";
import {
  hasProjectAdminTools,
  initiativeAccess,
  signedInPerson,
} from "@/mocks/scope.ts";
import { emitLive, mockState, onMockReset } from "@/mocks/state.ts";

import { directRoles, projects } from "./project-store.ts";

import type { Initiative, PersonRow } from "@/integrations/admin/types.ts";
import type { FixturePerson } from "@/mocks/fixtures/people.ts";
import type { FixtureTreeInitiative } from "@/mocks/fixtures/initiatives-tree.ts";

type Role = "viewer" | "contributor";

interface RosterState {
  ownerId: string;
  version: number;
  readonly members: Map<string, Role>;
}

type EditableInitiative = {
  -readonly [Key in keyof FixtureTreeInitiative]: FixtureTreeInitiative[Key];
} & {
  archived: boolean;
  description: string | null;
};

export type MockInitiativeEdit = Partial<
  Pick<
    EditableInitiative,
    | "name"
    | "ownerId"
    | "description"
    | "status"
    | "targetDate"
    | "parentId"
    | "archived"
    | "channels"
  >
>;

function initialTree(): EditableInitiative[] {
  return fixtureTree.map((item) => ({
    ...item,
    description: null,
    archived: false,
  }));
}

let initiativeTree = initialTree();

const adminOnly = "Initiative membership requires a human administrator.";
const maxVersion = 2_147_483_647;

function isRole(value: unknown): value is Role {
  return value === "viewer" || value === "contributor";
}

function initialRosters() {
  const rosters = new Map<string, RosterState>();

  for (const initiative of initiativeTree) {
    const members = new Map<string, Role>();

    for (const person of everyone) {
      const role = person.roles[initiative.id];

      if (person.kind === "human" && isRole(role)) members.set(person.id, role);
    }

    rosters.set(initiative.id, {
      ownerId: initiative.ownerId,
      version: initiative.version,
      members,
    });
  }

  return rosters;
}

let rosters = initialRosters();

/** Puts every roster back as the fixtures have it; `resetMockState` calls it. */
export function resetAdminMock() {
  initiativeTree = initialTree();
  rosters = initialRosters();
}

onMockReset(resetAdminMock);

function personById(id: string) {
  return everyone.find((person) => person.id === id);
}

/** The initiative and those above it, nearest first. */
function chainOf(id: string) {
  const chain: EditableInitiative[] = [];
  let current = initiativeTree.find((item) => item.id === id);

  while (current !== undefined && !chain.includes(current)) {
    chain.push(current);

    const parentId = current.parentId;

    current =
      parentId === null
        ? undefined
        : initiativeTree.find((item) => item.id === parentId);
  }

  return chain;
}

/** The persona's role in an initiative by the access rule, if any. */
function scopedRole(id: string) {
  const person = signedInPerson();
  const chain = chainOf(id);

  if (chain.some((item) => rosters.get(item.id)?.ownerId === person.id))
    return { role: "owner", from: chain[0]?.id ?? null } as const;

  for (const item of chain) {
    const role = rosters.get(item.id)?.members.get(person.id);

    if (role !== undefined) return { role, from: item.id } as const;
  }

  return null;
}

/** The persona's access to an initiative; undefined when it cannot read it. */
function accessTo(
  id: string,
): NonNullable<Initiative["access"]> | null | undefined {
  // Administrators and organisation mode follow the shared scope.
  if (signedInPerson().isAdmin || mockState().api !== "accessContract")
    return initiativeAccess(id);

  const found = scopedRole(id);

  if (found === null) return;

  const owner = found.role === "owner";
  const here = found.from === id;
  let source: "owner" | "direct" | "inherited" = "inherited";

  if (owner) source = "owner";
  else if (here) source = "direct";

  return {
    role: found.role,
    source,
    fromInitiativeId: here ? null : found.from,
    canEditWork: owner || found.role === "contributor",
    canManageSettings: owner,
    canManageMembers: owner,
    canTransferOwnership: owner,
  };
}

function initiativeDto(
  item: EditableInitiative,
  access: NonNullable<Initiative["access"]> | null,
): Initiative {
  const roster = rosters.get(item.id);
  const ownerId = roster?.ownerId ?? item.ownerId;

  const own = projects.filter(
    (project) => project.initiativeId === item.id && !project.archived,
  );

  const chain = chainOf(item.id);
  const path = chain.toReversed().slice(0, -1);

  const effective = chain.find((row) => row.fleetIds?.length)?.fleetIds ?? [];

  const ancestorArchived = path.some((above) => above.archived);

  const health = (value: (typeof own)[number]["health"]) =>
    own.filter((project) => project.health === value).length;

  return {
    id: item.id,
    name: item.name,
    channels: item.channels,
    stakeholders: item.stakeholders,
    access:
      access && (item.archived || ancestorArchived)
        ? {
            ...access,
            canEditWork: false,
            canManageSettings: false,
            canManageMembers: false,
            canTransferOwnership: false,
          }
        : access,
    fleetId: null,
    fleet: null,
    fleetIds: [...(item.fleetIds ?? [])],
    effectiveFleetIds: [...effective],
    parentId: item.parentId,
    level: path.length + 1,
    path: path.map((above) => ({
      id: above.id,
      name: above.name,
      archived: above.archived,
    })),
    childCount: initiativeTree.filter((other) => other.parentId === item.id)
      .length,
    status: item.status,
    ownerId,
    ownerName: personById(ownerId)?.displayName ?? null,
    ownerAvailable: personById(ownerId) !== undefined,
    targetDate: item.targetDate,
    archived: item.archived,
    ancestorArchived,
    rollUp: {
      projectCount: own.length,
      completedCount: own.filter((project) => project.status === "completed")
        .length,
      openHealth: {
        offTrack: health("offTrack"),
        atRisk: health("atRisk"),
        onTrack: health("onTrack"),
        noUpdate: health(null),
      },
    },
    version: roster?.version ?? item.version,
    createdAt: "2026-09-01T09:00:00Z",
    updatedAt: "2026-12-01T09:00:00Z",
  };
}

export function mockInitiativeDetail(id: string) {
  const item = initiativeTree.find((entry) => entry.id === id);
  const access = accessTo(id);

  if (!item || access === undefined) return;

  const detail = initiativeDto(item, access);

  return {
    ...detail,
    description: item.description,
    directProjectCount: detail.rollUp.projectCount,
    today: "2026-12-01",
  };
}

export function applyMockInitiativeEdit(
  id: string,
  change: MockInitiativeEdit,
) {
  const index = initiativeTree.findIndex((entry) => entry.id === id);
  const item = initiativeTree[index];

  if (!item) return;

  initiativeTree[index] = { ...item, ...change };
  const roster = rosters.get(id);

  if (roster && change.ownerId) roster.ownerId = change.ownerId;
  bumpMockInitiativeVersion(id);
}

export function setMockStakeholders(
  id: string,
  stakeholders: EditableInitiative["stakeholders"],
) {
  const index = initiativeTree.findIndex((entry) => entry.id === id);
  const item = initiativeTree[index];

  // The stakeholder endpoints do not increment the initiative version.
  if (item) initiativeTree[index] = { ...item, stakeholders };
}

export function bumpMockInitiativeVersion(id: string) {
  const roster = rosters.get(id);

  if (roster) roster.version += 1;
}

export function mockInitiativeMemberIds(id: string) {
  return [...(rosters.get(id)?.members.keys() ?? [])].toSorted();
}

/** A row of the access view, from the rosters as they are now. */
function personRow(person: FixturePerson): PersonRow {
  const memberships: { initiativeId: string; role: Role }[] = [];
  const owned: string[] = [];

  for (const [initiativeId, roster] of rosters) {
    const role = roster.members.get(person.id);

    if (role !== undefined) memberships.push({ initiativeId, role });

    if (roster.ownerId === person.id) owned.push(initiativeId);
  }

  return {
    id: person.id,
    displayName: person.displayName,
    username: person.username,
    kind: "human",
    email: person.email,
    isAdmin: person.isAdmin,
    isAdminForAllSignIns: person.isAdmin,
    initiativeMemberships: memberships,
    ...(hasProjectAdminTools() && {
      projectMemberships: directRoles(person.id),
    }),
    ownedInitiativeIds: owned,
    lastActiveAt: person.lastActiveAt,
  };
}

/** The checks every roster route makes before it reads or writes. */
function rosterFor(id: string) {
  if (!signedInPerson().isAdmin) return { failure: problem(403, adminOnly) };

  const roster = rosters.get(id);

  if (roster === undefined)
    return { failure: problem(404, "Initiative not found.") };

  return { roster };
}

/** Roster cursors carry the version they were issued for: `<version>.<offset>`. */
function rosterPage(id: string, roster: RosterState, url: URL) {
  const cursor = url.searchParams.get("cursor");
  const paged = new URL(url);

  if (cursor !== null) {
    const [version, offset] = cursor.split(".");

    // The API keeps the version among a cursor's filters.
    if (Number(version) !== roster.version)
      return problem(400, "The cursor is invalid for these filters.", {
        errors: {},
      });

    paged.searchParams.set("cursor", offset ?? "0");
  }

  const items = [...roster.members]
    .flatMap(([userId, role]) => {
      const person = personById(userId);

      return person === undefined
        ? []
        : [{ userId, displayName: person.displayName, role }];
    })
    .toSorted((a, b) => a.userId.localeCompare(b.userId));

  return { items, paged, id };
}

function changeRoster(
  id: string,
  userId: string,
  version: number,
  role: Role | null,
) {
  const checked = rosterFor(id);

  if (checked.failure) return checked.failure;

  const { roster } = checked;

  if (version !== roster.version)
    return problem(409, "The initiative version is stale.", {
      currentVersion: roster.version,
    });

  const person = personById(userId);

  if (role !== null && person?.kind !== "human")
    return problem(400, "Membership requires an active organisation member.");

  const member =
    role === null || person === undefined
      ? null
      : { userId, displayName: person.displayName, role };

  if ((roster.members.get(userId) ?? null) === role)
    return HttpResponse.json({ initiativeId: id, version, member });

  if (version === maxVersion)
    return problem(409, "The initiative version limit is reached.", {
      currentVersion: version,
    });

  if (role === null) roster.members.delete(userId);
  else roster.members.set(userId, role);

  roster.version = version + 1;

  // Only the member's own scoped access changes, and only they are told; in
  // organisation mode everyone reaches every project, so nobody is.
  if (mockState().api === "accessContract" && userId === signedInPerson().id)
    emitLive({ event: "accessChanged", data: {} });

  return HttpResponse.json({
    initiativeId: id,
    version: roster.version,
    member,
  });
}

/** The initiatives the persona reaches, in the API's shape. */
export function readableInitiatives(): Initiative[] {
  return initiativeTree.flatMap((item) => {
    const access = accessTo(item.id);

    return access === undefined ? [] : [initiativeDto(item, access)];
  });
}

/**
 * `GET /users?view=initiativeAccess`: every person with their memberships
 * and owned initiatives as the rosters have them now. Administrators only.
 */
export function accessView(url: URL) {
  if (
    ["project", "projectKeys", "decisionAssignees", "reviewInitiative"].some(
      (name) => url.searchParams.has(name),
    )
  )
    return problem(
      400,
      "The initiative access view is for the whole organisation.",
    );

  if (!signedInPerson().isAdmin) return problem(403, adminOnly);

  const withoutMembership = url.searchParams.get("membership") === "none";

  const rows = everyone
    .flatMap((person) => {
      if (person.kind !== "human") return [];

      const row = personRow(person);

      const waiting =
        !row.isAdminForAllSignIns &&
        row.initiativeMemberships?.length === 0 &&
        row.ownedInitiativeIds?.length === 0 &&
        (row.projectMemberships?.length ?? 0) === 0;

      return withoutMembership && !waiting ? [] : [row];
    })
    .toSorted((a, b) => compareNames(a.displayName, b.displayName));

  return pageResponse(rows, url);
}

export const handlers = [
  http.post(
    "*/api/v1/initiatives",
    mockRoute(async ({ request }) => {
      const actor = signedInPerson();

      if (!actor.isAdmin || actor.kind !== "human")
        return problem(403, adminOnly);

      const body: unknown = await request.json();

      if (!isRecord(body)) return problem(400, "Provide a name and owner.");

      const { name, ownerId, parentId } = body;

      const owner =
        typeof ownerId === "string" ? personById(ownerId) : undefined;

      const scoped = mockState().api === "accessContract";

      if (
        typeof name !== "string" ||
        !name.trim() ||
        name.length > 120 ||
        typeof ownerId !== "string" ||
        !owner ||
        (scoped && owner.kind !== "human") ||
        !(parentId === null || typeof parentId === "string")
      )
        return problem(400, "Provide a name and owner.");

      const parent = readableInitiatives().find((item) => item.id === parentId);

      if (
        parentId !== null &&
        (!parent ||
          parent.archived ||
          parent.ancestorArchived ||
          parent.level >= 5 ||
          !(parent.status === "planned" || parent.status === "active"))
      )
        return problem(400, "Choose an available parent initiative.");

      const id = crypto.randomUUID();

      initiativeTree.push({
        id,
        name: name.trim(),
        ownerId,
        parentId,
        description: null,
        channels: "",
        archived: false,
        status: "planned",
        stakeholders: [],
        targetDate: null,
        version: 1,
      });
      rosters.set(id, { ownerId, version: 1, members: new Map() });

      if (scoped && ownerId === actor.id)
        emitLive({ event: "accessChanged", data: {} });

      return HttpResponse.json(mockInitiativeDetail(id), { status: 201 });
    }),
  ),
  http.get(
    "*/api/v1/initiatives",
    mockRoute(({ request }) => {
      const url = new URL(request.url);
      const rootId = url.searchParams.get("rootId");

      const items = readableInitiatives().filter(
        (item) =>
          (url.searchParams.get("includeArchived") === "true" ||
            (!item.archived && !item.ancestorArchived)) &&
          (rootId === null ||
            chainOf(item.id).some((above) => above.id === rootId)),
      );

      const page = paginate(items, url);

      if (page instanceof Response) return page;

      return HttpResponse.json({
        ...page,
        totalCount: items.length,
        maxLevel: Math.max(1, ...items.map((item) => item.level)),
        today: new Date().toISOString().slice(0, 10),
      });
    }),
  ),

  http.get<{ id: string }>(
    "*/api/v1/initiatives/:id/members",
    mockRoute(({ request, params }) => {
      const checked = rosterFor(params.id);

      if (checked.failure) return checked.failure;

      const { roster } = checked;
      const read = rosterPage(params.id, roster, new URL(request.url));

      if (read instanceof Response) return read;

      const page = paginate(read.items, read.paged);

      if (page instanceof Response) return page;

      return HttpResponse.json({
        ownerId: roster.ownerId,
        version: roster.version,
        items: page.items,
        nextCursor:
          page.nextCursor === null
            ? null
            : `${roster.version}.${page.nextCursor}`,
      });
    }),
  ),

  http.put<{ id: string; userId: string }>(
    "*/api/v1/initiatives/:id/members/:userId",
    mockRoute(async ({ request, params }) => {
      const body: unknown = await request.json();
      const role = isRecord(body) ? body["role"] : undefined;
      const version = isRecord(body) ? body["version"] : undefined;
      const errors: Record<string, string[]> = {};

      if (!isRole(role)) errors["role"] = ["Choose viewer or contributor."];

      if (typeof version !== "number" || !Number.isInteger(version))
        errors["version"] = ["Send the initiative's version."];

      if (
        !isRole(role) ||
        typeof version !== "number" ||
        Object.keys(errors).length > 0
      )
        return problem(400, "Send a role and the initiative's version.", {
          errors,
        });

      return changeRoster(params.id, params.userId, version, role);
    }),
  ),

  http.delete<{ id: string; userId: string }>(
    "*/api/v1/initiatives/:id/members/:userId",
    mockRoute(({ request, params }) => {
      const version = Number(new URL(request.url).searchParams.get("version"));

      if (!Number.isInteger(version) || version < 1)
        return problem(400, "Send the initiative's version.", {
          errors: { version: ["Send the initiative's version."] },
        });

      return changeRoster(params.id, params.userId, version, null);
    }),
  ),
];
