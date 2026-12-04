import type { SQL } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { isAdministrator, memberKind, type Member } from "../../identity";
import { byKey, page } from "../../paging";
import { problem } from "../../problems";
import { type cycles, type states, stateTypes, type users } from "../../schema";
import {
  type initiativeAuthorisation,
  type InitiativePolicy,
  waitingForInitiative,
} from "../initiative-access/policy";
import type { ProjectLookup } from "../project-lookup/lookup";

type StateRow = typeof states.$inferSelect;
type CycleRow = typeof cycles.$inferSelect;
type UserRow = typeof users.$inferSelect;
type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;
type Page = { cursor?: string; limit?: number };
export type UserListQuery = Page & {
  project?: string;
  decisionAssignees?: "true";
  kind?: ReturnType<typeof memberKind>;
};

export type ProjectInventory = {
  readonly project: (org: string, reference: string) => Query<ProjectLookup | null>;
  readonly states: (org: string, projectId: string) => Query<readonly StateRow[]>;
  readonly users: (org: string) => Query<readonly UserRow[]>;
  readonly cycles: (org: string, projectId?: string) => Query<readonly CycleRow[]>;
};

export type InventoryFilters = {
  readonly policy?: InitiativePolicy | null;
  readonly cycle?: SQL | undefined;
};

function projectId(inventory: ProjectInventory, org: string, reference: string) {
  return Effect.gen(function* () {
    const found = yield* inventory.project(org, reference);
    if (!found) return yield* Effect.fail(problem(404, "Project not found."));
    return found.project.id;
  });
}

export function projectStatesWith(
  inventory: ProjectInventory,
  org: string,
  reference: string,
  query: Page,
) {
  return Effect.gen(function* () {
    const id = yield* projectId(inventory, org, reference);
    const rows = yield* inventory.states(org, id);
    const key = (row: StateRow) =>
      `${stateTypes.indexOf(row.type)}:${String(row.position).padStart(8, "0")}:${row.id}`;
    return yield* page(
      [...rows].sort(byKey(key)),
      { org, states: id },
      key,
      query.limit,
      query.cursor,
    );
  });
}

function pageUsers(rows: readonly UserRow[], org: string, query: UserListQuery, project?: string) {
  return Effect.gen(function* () {
    const key = (row: UserRow) => `${row.displayName.toLowerCase()}:${row.id}`;
    const result = yield* page(
      [...rows].sort(byKey(key)),
      {
        org,
        resource: "users",
        project,
        kind: query.kind,
        decisionAssignees: query.decisionAssignees,
      },
      key,
      query.limit,
      query.cursor,
    );
    return {
      ...result,
      items: result.items.map(({ id, displayName, username, email, agentRank }) => ({
        id,
        displayName,
        username,
        email,
        kind: memberKind({ agentRank }),
      })),
    };
  });
}

export function listUsersInScopeWith(
  inventory: ProjectInventory,
  member: Member,
  query: UserListQuery,
  authorisation: ReturnType<typeof initiativeAuthorisation>,
) {
  return Effect.gen(function* () {
    const org = member.organisationId;
    const mode = yield* authorisation.mode(member);
    if (query.decisionAssignees && !query.project)
      return yield* Effect.fail(problem(400, "Choose a project to list decision assignees."));
    const lookup =
      (mode === "scoped" || query.decisionAssignees) && query.project
        ? yield* inventory.project(org, query.project)
        : undefined;
    if (lookup === null) return yield* Effect.fail(problem(404, "Project not found."));
    const project = lookup?.project;
    const scope =
      mode === "scoped" && (project || !isAdministrator(member))
        ? yield* authorisation.load(member, undefined, mode)
        : null;
    if (
      mode === "scoped" &&
      project &&
      !isAdministrator(member) &&
      (!project.initiativeId || !scope?.grants.has(project.initiativeId))
    )
      return yield* Effect.fail(problem(404, "Project not found."));
    if (query.decisionAssignees && project?.archivedAt)
      return yield* pageUsers([], org, query, project.id);
    if (scope?.waiting && !project) return yield* Effect.fail(waitingForInitiative());
    const users = yield* inventory.users(org);
    const rows = users.filter(
      (person) =>
        (!query.kind || memberKind(person) === query.kind) &&
        (!query.decisionAssignees || (!person.agentRank && person.active)),
    );
    if (!scope) return yield* pageUsers(rows, org, query, project?.id);
    const allowed = yield* authorisation.usersInScope(
      org,
      scope.rows,
      rows,
      new Set(project ? (project.initiativeId ? [project.initiativeId] : []) : scope.grants.keys()),
      project?.initiativeId === null,
      Boolean(query.decisionAssignees),
    );
    return yield* pageUsers(
      rows.filter(({ id }) => allowed.has(id) || (!project && id === member.id)),
      org,
      query,
      project?.id,
    );
  });
}

export function listCyclesWith(
  inventory: ProjectInventory,
  org: string,
  query: Page & { project?: string },
) {
  return Effect.gen(function* () {
    const id = query.project ? yield* projectId(inventory, org, query.project) : undefined;
    const rows = yield* inventory.cycles(org, id);
    const key = (row: CycleRow) => `${row.startDate}:${row.id}`;
    return yield* page(
      [...rows].sort(byKey(key)),
      { org, cycles: id },
      key,
      query.limit,
      query.cursor,
    );
  });
}
