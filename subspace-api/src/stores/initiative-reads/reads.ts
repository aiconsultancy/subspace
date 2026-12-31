import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { directFleetIds } from "../../initiative-access";
import { isAdministrator, type Member } from "../../identity";
import { type InitiativeQuery, maxInitiativeAncestorDepth } from "../../initiative-contract";
import {
  initiativeAccessDto,
  type InitiativePolicy,
  waitingForInitiative,
} from "../../initiative-policy";
import { byKey, page } from "../../paging";
import { problem } from "../../problems";
import { projectDto } from "../../projects";
import type { initiatives, initiativeStakeholders, projects, users } from "../../schema";
import { dateTime, today } from "../../validation";
import { fleetReadDto } from "../fleet-reads/reads";
import type { initiativeAuthorisation } from "../initiative-access/policy";

export type InitiativeRow = typeof initiatives.$inferSelect & { fleetIds?: readonly string[] };
type ContactRow = typeof initiativeStakeholders.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;
type UserRow = typeof users.$inferSelect;
type FleetDto = ReturnType<typeof fleetReadDto>;

export const stakeholderDto = (row: ContactRow) => ({
  id: row.id,
  name: row.name,
  role: row.role,
  slackHandle: row.slackHandle,
  teamsHandle: row.teamsHandle,
  userId: row.userId,
});
type StakeholderDto = ReturnType<typeof stakeholderDto>;

/** An initiative with its owner, its own fleet and its contacts, as every backend loads them. */
type InitiativeEntry = {
  initiative: InitiativeRow;
  ownerName: string;
  ownerAvailable: boolean;
  fleet: FleetDto | null;
  stakeholders: StakeholderDto[];
};
export type InitiativeRows = ReadonlyMap<string, InitiativeEntry>;

export type InitiativeProjectRow = { project: ProjectRow; lead: UserRow };

export type InitiativeReadError = EffectDrizzleQueryError | ReturnType<typeof problem<404>>;

/**
 * The reads a backend supplies to the shared policy. Each runs in the caller's snapshot. `policy`
 * is the backend's access check for this caller over the rows it has already loaded.
 */
export type InitiativeReads = {
  memberInitiativeIds: (
    organisationId: string,
    userId: string,
  ) => Effect.Effect<string[], EffectDrizzleQueryError>;
  rows: (organisationId: string) => Effect.Effect<InitiativeRows, EffectDrizzleQueryError>;
  projects: (
    organisationId: string,
  ) => Effect.Effect<InitiativeProjectRow[], EffectDrizzleQueryError>;
  policy: (
    member: Member,
    rows: ReadonlyMap<string, InitiativeRow>,
  ) => Effect.Effect<InitiativePolicy, InitiativeReadError>;
};

/** The fleets the initiatives name, each once, ready for their DTOs. */
export function distinctFleets<F extends { readonly id: string }>(
  rows: readonly { readonly fleet: F | null }[],
) {
  return [
    ...new Map(rows.flatMap(({ fleet }) => (fleet ? [[fleet.id, fleet] as const] : []))).values(),
  ];
}

type LoadedInitiative = {
  readonly initiative: InitiativeRow;
  readonly ownerName: string;
  readonly ownerAvailable: boolean;
};

/** Joins loaded initiatives with their contacts and fleet DTOs, in arrival order. */
export function joinInitiativeRows(
  rows: readonly LoadedInitiative[],
  contacts: readonly ContactRow[],
  fleets: ReadonlyMap<string, FleetDto>,
): InitiativeRows {
  const byInitiative = Map.groupBy(contacts, ({ initiativeId }) => initiativeId);
  return new Map<string, InitiativeEntry>(
    rows.map(({ initiative, ownerName, ownerAvailable }) => [
      initiative.id,
      {
        initiative,
        ownerName,
        ownerAvailable,
        fleet: fleets.get(initiative.fleetId ?? "") ?? null,
        stakeholders: (byInitiative.get(initiative.id) ?? []).map(stakeholderDto),
      },
    ]),
  );
}

/** The initiative rows alone, as the shared access policy reads them. */
export const initiativeRowsOf = (rows: InitiativeRows) =>
  new Map([...rows].map(([id, entry]) => [id, entry.initiative] as const));

export function policyOf(
  store: Pick<InitiativeReads, "policy">,
  member: Member,
  rows: InitiativeRows,
) {
  return store.policy(member, initiativeRowsOf(rows));
}

const statusRank = { active: 0, planned: 1, completed: 2, canceled: 3 } as const;
const levelKey = (row: InitiativeRow) =>
  `${statusRank[row.status]}:${row.targetDate ?? "9999-12-31"}:${row.id}`;

export function ancestors(row: InitiativeRow, rows: InitiativeRows) {
  const result: InitiativeRow[] = [];
  let id = row.parentId;
  while (id && result.length < maxInitiativeAncestorDepth) {
    const parent = rows.get(id)?.initiative;
    if (!parent) break;
    result.unshift(parent);
    id = parent.parentId;
  }
  return result;
}

/** Each branch inherits the nearest nonempty set of fleet assignments. */
export function effectiveFleets(row: InitiativeRow, rows: InitiativeRows) {
  return (
    [row, ...ancestors(row, rows).reverse()].map(directFleetIds).find((ids) => ids.length > 0) ?? []
  );
}

/**
 * A registered agent counts as a member of every initiative that belongs to its fleet, so the
 * fleet's agents find their fleet's work without an explicit membership. Issue, comment and other
 * work access is organisation-wide for every active member; membership decides only this list.
 */
export function fleetAgentOf(
  member: Pick<Member, "agentRank" | "agentFleetId">,
  row: InitiativeRow,
  rows: InitiativeRows,
) {
  return Boolean(
    member.agentRank &&
    member.agentFleetId &&
    effectiveFleets(row, rows).includes(member.agentFleetId),
  );
}

/** Whether an initiative is archived itself or lies below an archived one. */
export function inArchivedBranch(row: InitiativeRow, rows: InitiativeRows) {
  return row.archived || ancestors(row, rows).some((parent) => parent.archived);
}

function visiblePath(row: InitiativeRow, rows: InitiativeRows, policy: InitiativePolicy) {
  return ancestors(row, rows).filter(({ id }) => policy.grants.has(id));
}

function membership(
  row: InitiativeEntry,
  member: Member,
  policy: InitiativePolicy,
  rows: InitiativeRows,
) {
  const { id, name, channels, fleetId } = row.initiative;
  return {
    id,
    name,
    channels,
    fleetId,
    fleetIds: directFleetIds(row.initiative),
    effectiveFleetIds: effectiveFleets(row.initiative, rows),
    stakeholders: row.stakeholders,
    access: initiativeAccessDto(member, row.initiative, policy),
    fleet: row.fleet,
  };
}

function detail(
  row: InitiativeEntry,
  rows: InitiativeRows,
  projects: readonly InitiativeProjectRow[],
  member: Member,
  policy: InitiativePolicy,
  includeArchived = false,
) {
  const initiative = row.initiative;
  const path = visiblePath(initiative, rows, policy);
  const subtree = new Set(
    [...rows.values()]
      .filter(
        ({ initiative: candidate }) =>
          policy.grants.has(candidate.id) &&
          (candidate.id === initiative.id ||
            ancestors(candidate, rows).some(({ id }) => id === initiative.id)),
      )
      .map(({ initiative }) => initiative.id),
  );
  const unarchived = projects
    .map(({ project }) => project)
    .filter((p) => !p.archivedAt && p.initiativeId && subtree.has(p.initiativeId));
  return {
    ...membership(row, member, policy, rows),
    parentId:
      initiative.parentId && policy.grants.has(initiative.parentId) ? initiative.parentId : null,
    path: path.map(({ id, name, archived }) => ({ id, name, archived })),
    level: path.length + 1,
    childCount: [...rows.values()].filter(
      ({ initiative: child }) =>
        policy.grants.has(child.id) &&
        child.parentId === initiative.id &&
        (includeArchived || !child.archived),
    ).length,
    status: initiative.status,
    ownerId: initiative.ownerId,
    ownerName: row.ownerName,
    ownerAvailable: row.ownerAvailable,
    targetDate: initiative.targetDate,
    archived: initiative.archived,
    ancestorArchived: ancestors(initiative, rows).some((parent) => parent.archived),
    rollUp: {
      projectCount: unarchived.length,
      completedCount: unarchived.filter((p) => p.status === "completed").length,
      openHealth: {
        offTrack: unarchived.filter(
          (p) => p.health === "offTrack" && p.status !== "completed" && p.status !== "canceled",
        ).length,
        atRisk: unarchived.filter(
          (p) => p.health === "atRisk" && p.status !== "completed" && p.status !== "canceled",
        ).length,
        onTrack: unarchived.filter(
          (p) => p.health === "onTrack" && p.status !== "completed" && p.status !== "canceled",
        ).length,
        noUpdate: unarchived.filter(
          (p) => !p.health && p.status !== "completed" && p.status !== "canceled",
        ).length,
      },
    },
    version: initiative.version,
    createdAt: dateTime(initiative.createdAt),
    updatedAt: dateTime(initiative.updatedAt),
    description: initiative.description,
    directProjectCount: unarchived.filter((p) => p.initiativeId === initiative.id).length,
    today: today(),
  };
}

function memberships(
  store: InitiativeReads,
  member: Member,
  rows: InitiativeRows,
  policy: InitiativePolicy,
) {
  return Effect.gen(function* () {
    // Under scoped access the policy's grants already come from the memberships.
    const scoped = policy.mode === "scoped";
    const ids = new Set(
      scoped ? [] : yield* store.memberInitiativeIds(member.organisationId, member.id),
    );
    return [...rows.values()].filter(
      ({ initiative }) =>
        (scoped
          ? policy.grants.has(initiative.id)
          : ids.has(initiative.id) || fleetAgentOf(member, initiative, rows)) &&
        !inArchivedBranch(initiative, rows),
    );
  });
}

export function memberInitiativesWith(store: InitiativeReads, member: Member) {
  return Effect.gen(function* () {
    const rows = yield* store.rows(member.organisationId);
    const policy = yield* policyOf(store, member, rows);
    const items = (yield* memberships(store, member, rows, policy)).map((row) =>
      membership(row, member, policy, rows),
    );
    return { items };
  });
}

/** One page of the initiatives that `policy` shows. The rows and policy are of the store's snapshot. */
function initiativePage(
  store: InitiativeReads,
  member: Member,
  query: typeof InitiativeQuery.Type,
  rows: InitiativeRows,
  policy: InitiativePolicy,
) {
  return Effect.gen(function* () {
    const { search, ownerId, status, includeArchived, rootId, assignable, limit, cursor } = query;
    if (rootId && !policy.grants.has(rootId))
      return yield* Effect.fail(problem(404, "Root initiative not found."));
    if (policy.waiting) return yield* Effect.fail(waitingForInitiative());
    const searchTerm = search?.trim().toLowerCase();
    const flat = Boolean(searchTerm || ownerId || status);
    const matched = [...rows.values()].filter(({ initiative: row }) => {
      const archived = inArchivedBranch(row, rows);
      return (
        policy.grants.has(row.id) &&
        (includeArchived || !archived) &&
        (!searchTerm || row.name.toLowerCase().includes(searchTerm)) &&
        (!ownerId || row.ownerId === ownerId) &&
        (!status || row.status === status) &&
        (!rootId || ancestors(row, rows).some((parent) => parent.id === rootId)) &&
        (!assignable || (!archived && (row.status === "active" || row.status === "planned")))
      );
    });
    const key = ({ initiative }: InitiativeEntry) =>
      flat
        ? levelKey(initiative)
        : [...visiblePath(initiative, rows, policy), initiative].map(levelKey).join("/");
    const results = yield* page(
      matched.sort(byKey(key)),
      {
        organisation: member.organisationId,
        member: member.id,
        searchTerm,
        ownerId,
        status,
        includeArchived,
        rootId,
        assignable,
      },
      key,
      limit,
      cursor,
    );
    const projects = yield* store.projects(member.organisationId);
    return {
      items: results.items.map((row) =>
        detail(row, rows, projects, member, policy, includeArchived),
      ),
      nextCursor: results.nextCursor,
      totalCount: matched.length,
      maxLevel: matched.reduce(
        (max, { initiative }) => Math.max(max, visiblePath(initiative, rows, policy).length + 1),
        0,
      ),
      today: today(),
    };
  });
}

export function listInitiativesWith(
  store: InitiativeReads,
  member: Member,
  query: typeof InitiativeQuery.Type,
) {
  return Effect.gen(function* () {
    const rows = yield* store.rows(member.organisationId);
    const policy = yield* policyOf(store, member, rows);
    return yield* initiativePage(store, member, query, rows, policy);
  });
}

/** The most initiatives that the shell opens with, which one page holds. */
const shellDirectoryLimit = 200;

/**
 * `/me` with the initiatives the sidebar opens with, both from one load of the caller's access.
 * The directory is left out while they wait for access, and where one page cannot hold it.
 */
export function shellProfileWith(
  store: InitiativeReads,
  authorisation: ReturnType<typeof initiativeAuthorisation>,
  member: Member,
) {
  return Effect.gen(function* () {
    const access = yield* authorisation.callerAccess(member);
    const profile = authorisation.profile(member, access);
    // The policy already holds every initiative, so its number is known before their details are.
    if (access.policy && (access.policy.waiting || access.policy.rows.size > shellDirectoryLimit))
      return profile;
    const rows = yield* store.rows(member.organisationId);
    if (rows.size > shellDirectoryLimit) return profile;
    const policy =
      access.policy ?? (yield* authorisation.load(member, initiativeRowsOf(rows), access.mode));
    const query = { includeArchived: true, limit: shellDirectoryLimit };
    const { items } = yield* initiativePage(store, member, query, rows, policy);
    const memberIds = (yield* memberships(store, member, rows, policy)).map(
      ({ initiative }) => initiative.id,
    );
    return { ...profile, directory: { items, memberIds } };
  });
}

export function readInitiativeWith(store: InitiativeReads, member: Member, id: string) {
  return Effect.gen(function* () {
    const rows = yield* store.rows(member.organisationId);
    const row = rows.get(id);
    const policy = yield* policyOf(store, member, rows);
    if (!row || !policy.grants.has(id))
      return yield* Effect.fail(problem(404, "Initiative not found."));
    return detail(row, rows, yield* store.projects(member.organisationId), member, policy);
  });
}

export function listInitiativeProjectsWith(
  store: InitiativeReads,
  member: Member,
  id: string,
  query: { scope?: "all" | "direct"; limit?: number; cursor?: string },
) {
  return Effect.gen(function* () {
    const rows = yield* store.rows(member.organisationId);
    const policy = yield* policyOf(store, member, rows);
    if (!policy.grants.has(id)) return yield* Effect.fail(problem(404, "Initiative not found."));
    const visible = new Map<
      string,
      {
        id: string;
        name: string;
        status: InitiativeRow["status"];
        archived: boolean;
        ancestorArchived: boolean;
        path: { id: string; name: string; archived: boolean }[];
      }
    >();
    for (const { initiative } of rows.values()) {
      if (!policy.grants.has(initiative.id)) continue;
      const path = visiblePath(initiative, rows, policy);
      const root = path.findIndex((parent) => parent.id === id);
      if (initiative.id === id || (query.scope !== "direct" && root >= 0)) {
        visible.set(initiative.id, {
          id: initiative.id,
          name: initiative.name,
          status: initiative.status,
          archived: initiative.archived,
          ancestorArchived: path.some((parent) => parent.archived),
          path:
            initiative.id === id
              ? []
              : path.slice(root + 1).map(({ id, name, archived }) => ({ id, name, archived })),
        });
      }
    }
    const projects = (yield* store.projects(member.organisationId)).filter(
      ({ project }) =>
        !project.archivedAt && project.initiativeId && visible.has(project.initiativeId),
    );
    const key = ({ project }: InitiativeProjectRow) =>
      `${project.name.toLowerCase()}:${project.id}`;
    const result = yield* page(
      projects.sort(byKey(key)),
      {
        org: member.organisationId,
        member: member.id,
        initiative: id,
        scope: query.scope ?? "all",
      },
      key,
      query.limit ?? 20,
      query.cursor,
    );
    const groupIds = new Set(
      result.items.flatMap(({ project }) => (project.initiativeId ? [project.initiativeId] : [])),
    );
    return {
      items: result.items.map(({ project, lead }) =>
        projectDto(
          project,
          lead,
          policy.mode === "scoped" && !isAdministrator(member) ? policy : null,
          member,
        ),
      ),
      nextCursor: result.nextCursor,
      groups: [...visible.values()].filter((item) => groupIds.has(item.id)),
      totalCount: projects.length,
      directCount: projects.filter(({ project }) => project.initiativeId === id).length,
    };
  });
}
