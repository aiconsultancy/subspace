import type { SQL } from "drizzle-orm";
import { visibleProject } from "../initiative-access/policy";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { isAdministrator, memberKind, type Member } from "../../identity";
import { byKey, page } from "../../paging";
import { problem } from "../../problems";
import { type cycles, type states, stateTypes, type users } from "../../schema";
import {
  type initiativeAuthorisation,
  type InitiativePolicy,
  type ProjectScopeTarget,
  waitingForInitiative,
} from "../initiative-access/policy";
import { planningAnchor, planningPage } from "../planning-page";
import type { CycleFilter, CycleScope } from "./cycles";
import type { ProjectLookup } from "../project-lookup/lookup";

type StateRow = typeof states.$inferSelect;
type CycleRow = typeof cycles.$inferSelect;
type UserRow = typeof users.$inferSelect;
type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;
type Page = { cursor?: string; limit?: number };
export type CycleListQuery = Page & {
  project?: string;
  state?: CycleRow["state"] | "finished";
  number?: number;
};
export type UserListQuery = Page & {
  project?: string;
  projectKeys?: readonly string[];
  decisionAssignees?: "true";
  reviewInitiative?: string;
  kind?: ReturnType<typeof memberKind>;
  q?: string;
};

export type ProjectInventory = {
  readonly project: (org: string, reference: string) => Query<ProjectLookup | null>;
  /** The projects of these upper-case keys that the policy lets the caller see. */
  readonly projectsByKey: (
    org: string,
    keys: string[],
    policy: InitiativePolicy | null,
  ) => Query<readonly ProjectScopeTarget[]>;
  readonly states: (org: string, projectId: string) => Query<readonly StateRow[]>;
  readonly users: (org: string, q?: string) => Query<readonly UserRow[]>;
  readonly cycleCount: (org: string, scope: CycleScope) => Query<readonly { total: number }[]>;
  readonly cycles: (org: string, filter: CycleFilter) => Query<readonly CycleRow[]>;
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
        projectKeys: query.projectKeys,
        kind: query.kind,
        q: query.q,
        decisionAssignees: query.decisionAssignees,
        reviewInitiative: query.reviewInitiative?.toLowerCase(),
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

function initiativeReviewers(
  inventory: ProjectInventory,
  member: Member,
  query: UserListQuery,
  authorisation: ReturnType<typeof initiativeAuthorisation>,
  id: string,
) {
  return Effect.gen(function* () {
    if (query.project || query.projectKeys || query.decisionAssignees || query.kind === "agent")
      return yield* Effect.fail(problem(400, "Choose an initiative and human reviewers only."));
    const actor = yield* authorisation.currentActor(member);
    const scope = yield* authorisation.load(actor);
    const grant = scope.grants.get(id);
    if (
      !grant ||
      actor.agentRank ||
      (!isAdministrator(actor) && scope.rows.get(id)?.ownerId !== actor.id)
    )
      return yield* Effect.fail(problem(404, "Initiative not found."));
    const org = actor.organisationId;
    if (grant.archived) return yield* pageUsers([], org, query);
    const people = (yield* inventory.users(org, query.q)).filter((person) => !person.agentRank);
    if (scope.mode === "organisation") return yield* pageUsers(people, org, query);
    const allowed = yield* authorisation.usersInScope(org, scope.rows, people, new Set([id]), true);
    return yield* pageUsers(
      people.filter(({ id }) => allowed.has(id)),
      org,
      query,
    );
  });
}

export function listUsersInScopeWith(
  inventory: ProjectInventory,
  member: Member,
  input: UserListQuery,
  authorisation: ReturnType<typeof initiativeAuthorisation>,
) {
  // One order and case, so that a cursor continues the same projects however they are named.
  const keys =
    input.projectKeys && [...new Set(input.projectKeys.map((key) => key.toUpperCase()))].toSorted();
  const query = { ...input, projectKeys: keys };
  return Effect.gen(function* () {
    if (query.reviewInitiative)
      return yield* initiativeReviewers(
        inventory,
        member,
        query,
        authorisation,
        query.reviewInitiative.toLowerCase(),
      );
    if (keys && query.project)
      return yield* Effect.fail(problem(400, "Name one project or several, not both."));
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
      mode === "scoped" && (project || keys || !isAdministrator(member))
        ? yield* authorisation.load(member, undefined, mode)
        : null;
    if (mode === "scoped" && project && !isAdministrator(member) && !visibleProject(scope, project))
      return yield* Effect.fail(problem(404, "Project not found."));
    if (query.decisionAssignees && project?.archivedAt)
      return yield* pageUsers([], org, query, project.id);
    if (scope?.waiting && !project && !keys) return yield* Effect.fail(waitingForInitiative());
    // A key adds the people that `project` would list for it, or nobody where that is not found.
    const projects = keys
      ? yield* inventory.projectsByKey(org, keys, isAdministrator(member) ? null : scope)
      : project && [project];
    if (projects?.length === 0) return yield* pageUsers([], org, query);
    const users = yield* inventory.users(org, query.q);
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
      new Set(projects ? [] : scope.grants.keys()),
      Boolean(query.decisionAssignees),
      projects,
    );
    return yield* pageUsers(
      rows.filter(({ id }) => allowed.has(id) || (!projects && id === member.id)),
      org,
      query,
      project?.id,
    );
  });
}

export function listCyclesWith(inventory: ProjectInventory, org: string, query: CycleListQuery) {
  return Effect.gen(function* () {
    const id = query.project ? yield* projectId(inventory, org, query.project) : undefined;
    const state = query.state === "finished" ? "closed" : query.state;
    const scope = { org, cycles: id, state, number: query.number };
    const after = yield* planningAnchor(scope, query.cursor, state ? "number" : "date");
    const limit = query.limit ?? 50;
    const filters = { projectId: id, state, number: query.number };
    const rows = yield* inventory.cycles(org, { ...filters, after, limit });
    const page = planningPage(rows, limit, scope, (row) => (state ? row.number : row.startDate));
    // A complete first page already contains every match.
    const total =
      !after && !page.nextCursor
        ? rows.length
        : (yield* inventory.cycleCount(org, filters))[0]!.total;
    return { ...page, total };
  });
}
