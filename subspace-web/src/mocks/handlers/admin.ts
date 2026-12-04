/**
 * Initiatives and who may reach them: `GET /initiatives` (every initiative
 * the persona reaches, with its owner, path and roll-up), the rosters with
 * their versioned writes, and the rows of the access view of `GET /users`
 * (served by `people.ts`, which owns that route). Rosters live in memory,
 * so writes show up on the next read and in the People view;
 * `resetMockState` puts them back.
 */
import { HttpResponse, http } from "msw";

import { isRecord } from "@/lib/is-record.ts";
import { initiativeTree } from "@/mocks/fixtures/initiatives-tree.ts";
import { everyone } from "@/mocks/fixtures/people.ts";
import { projects } from "@/mocks/fixtures/projects.ts";
import { mockRoute, paginate, problem } from "@/mocks/http.ts";
import { initiativeAccess, signedInPerson } from "@/mocks/scope.ts";
import { emitLive, mockState, onMockReset } from "@/mocks/state.ts";

import type { Initiative, PersonRow } from "@/integrations/admin/types.ts";
import type { FixturePerson } from "@/mocks/fixtures/people.ts";
import type { FixtureTreeInitiative } from "@/mocks/fixtures/initiatives-tree.ts";

type Role = "viewer" | "contributor";

interface RosterState {
  readonly ownerId: string;
  version: number;
  readonly members: Map<string, Role>;
}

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
  rosters = initialRosters();
}

onMockReset(resetAdminMock);

function personById(id: string) {
  return everyone.find((person) => person.id === id);
}

/** The initiative and those above it, nearest first. */
function chainOf(id: string) {
  const chain: FixtureTreeInitiative[] = [];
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
  // Administrators, organisation mode and the older API follow the shared scope.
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
  item: FixtureTreeInitiative,
  access: NonNullable<Initiative["access"]> | null,
): Initiative {
  const roster = rosters.get(item.id);
  const ownerId = roster?.ownerId ?? item.ownerId;

  const own = projects.filter(
    (project) => project.initiativeId === item.id && !project.archived,
  );

  const path = chainOf(item.id).toReversed().slice(0, -1);

  const health = (value: (typeof own)[number]["health"]) =>
    own.filter((project) => project.health === value).length;

  return {
    id: item.id,
    name: item.name,
    channels: item.channels,
    stakeholders: [],
    access,
    fleetId: null,
    fleet: null,
    parentId: item.parentId,
    level: path.length + 1,
    path: path.map((above) => ({
      id: above.id,
      name: above.name,
      archived: false,
    })),
    childCount: initiativeTree.filter((other) => other.parentId === item.id)
      .length,
    status: item.status,
    ownerId,
    ownerName: personById(ownerId)?.displayName ?? null,
    ownerAvailable: personById(ownerId) !== undefined,
    targetDate: item.targetDate,
    archived: false,
    ancestorArchived: false,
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
    initiativeMemberships: memberships,
    ownedInitiativeIds: owned,
    lastActiveAt: person.lastActiveAt,
  };
}

const collator = new Intl.Collator("en-GB", { sensitivity: "base" });

/** The checks every roster route makes before it reads or writes. */
function rosterFor(id: string) {
  if (mockState().api === "today")
    return { failure: problem(404, "No route matches this request.") };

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

    if (Number(version) !== roster.version)
      return problem(409, "The roster changed since this cursor.", {
        currentVersion: roster.version,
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
  if (mockState().api === "today")
    return problem(
      400,
      "Value [initiativeAccess] is not valid for a [UserView] property!",
    );

  if (
    url.searchParams.has("project") ||
    url.searchParams.has("decisionAssignees")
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
        row.initiativeMemberships?.length === 0 &&
        row.ownedInitiativeIds?.length === 0;

      return withoutMembership && !waiting ? [] : [row];
    })
    .toSorted((a, b) => collator.compare(a.displayName, b.displayName));

  return paginate(rows, url);
}

export const handlers = [
  http.get(
    "*/api/v1/initiatives",
    mockRoute(async ({ request }) => {
      const url = new URL(request.url);
      const rootId = url.searchParams.get("rootId");

      const items = readableInitiatives().filter(
        (item) =>
          rootId === null ||
          chainOf(item.id).some((above) => above.id === rootId),
      );

      const page = paginate(items, url);

      if (!page.ok) return page;

      const body: unknown = await page.json();
      const paged = isRecord(body) ? body : {};

      return HttpResponse.json({
        ...paged,
        totalCount: items.length,
        maxLevel: Math.max(1, ...items.map((item) => item.level)),
        today: new Date().toISOString().slice(0, 10),
      });
    }),
  ),

  http.get<{ id: string }>(
    "*/api/v1/initiatives/:id/members",
    mockRoute(async ({ request, params }) => {
      const checked = rosterFor(params.id);

      if (checked.failure) return checked.failure;

      const { roster } = checked;
      const read = rosterPage(params.id, roster, new URL(request.url));

      if (read instanceof Response) return read;

      const page = paginate(read.items, read.paged, { maxLimit: 100 });

      if (!page.ok) return page;

      const body: unknown = await page.json();
      const next = isRecord(body) ? body["nextCursor"] : null;

      return HttpResponse.json({
        ownerId: roster.ownerId,
        version: roster.version,
        items: isRecord(body) ? body["items"] : [],
        nextCursor:
          typeof next === "string" ? `${roster.version}.${next}` : null,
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
