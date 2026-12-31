import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { isAdministrator, publicProfile, requestRole, type Member } from "../../identity";
import {
  initiativeAccess,
  initiativeLineage,
  type InitiativeScopeNode,
} from "../../initiative-access";
import type { InitiativeMemberRole } from "../../initiative-contract";
import { problem, problemTypes, typedProblem } from "../../problems";

export type InitiativeAccessMode = "organisation" | "scoped";
type Role = typeof InitiativeMemberRole.Type;
export type ProjectScopeTarget = { id: string; initiativeId: string | null };
type DirectProjectMembership = {
  userId: string;
  projectId: string;
  initiativeId: string | null;
  role: Role;
};
type ProjectGrant = {
  role: Role | "owner" | null;
  source: string;
  fromInitiativeId: string | null;
  archived: boolean;
};
type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

export type InitiativeCaller = Pick<
  Member,
  "id" | "organisationId" | "role" | "agentRank" | "agentFleetId"
> &
  Partial<Pick<Member, "roleSource" | "tokenGrant">>;

export type InitiativeFailure = EffectDrizzleQueryError | ReturnType<typeof problem>;

export interface InitiativePolicyReads {
  readonly mode: (organisationId: string) => Query<InitiativeAccessMode | undefined>;
  readonly nodes: (
    member: InitiativeCaller,
    narrow: boolean,
  ) => Query<readonly (InitiativeScopeNode & { role: Role | null })[]>;
  readonly memberships: (
    organisationId: string,
    userIds: readonly string[],
  ) => Query<readonly { userId: string; initiativeId: string; role: Role }[]>;
  readonly projectMemberships: (
    organisationId: string,
    userIds: readonly string[],
  ) => Query<readonly DirectProjectMembership[]>;
  readonly actor: (member: InitiativeCaller) => Query<Member | undefined>;
}

export interface InitiativePolicy {
  readonly mode: InitiativeAccessMode;
  readonly rows: ReadonlyMap<string, InitiativeScopeNode>;
  readonly grants: ReturnType<typeof initiativeAccess>;
  readonly projectGrants: ReadonlyMap<string, ProjectGrant>;
  readonly waiting: boolean;
}

export function projectGrant(policy: InitiativePolicy, project: ProjectScopeTarget) {
  return project.initiativeId === null
    ? undefined
    : (policy.projectGrants.get(project.id) ?? policy.grants.get(project.initiativeId));
}

/** Project work requires current contributor access and an active project and grant. */
export function canEditProjectWork(
  project: { archivedAt: Date | null },
  policy: InitiativePolicy | null | undefined,
  grant: ProjectGrant | undefined,
) {
  return (
    !project.archivedAt &&
    (!policy || (grant !== undefined && !grant.archived && grant.role !== "viewer"))
  );
}

/** Its lead or an organisation admin manages a project, while its work can change. */
export function canManageProject(
  project: ProjectScopeTarget & { archivedAt: Date | null; leadId: string },
  policy: InitiativePolicy | null | undefined,
  member: Pick<Member, "id" | "role" | "agentRank">,
) {
  return (
    canEditProjectWork(project, policy, policy ? projectGrant(policy, project) : undefined) &&
    !member.agentRank &&
    (isAdministrator(member) || member.id === project.leadId)
  );
}

export function visibleProject(policy: InitiativePolicy | null, project: ProjectScopeTarget) {
  return !policy || projectGrant(policy, project) !== undefined;
}

function resolveProjectGrants(
  rows: ReadonlyMap<string, InitiativeScopeNode>,
  memberships: readonly DirectProjectMembership[],
) {
  const result = new Map<string, ProjectGrant>();
  for (const { projectId, initiativeId, role } of memberships) {
    if (!initiativeId) continue;
    const lineage = initiativeLineage(initiativeId, rows);
    if (!lineage.length) continue;
    result.set(projectId, {
      role,
      archived: lineage.some((row) => row.archived),
      source: "direct",
      fromInitiativeId: null,
    });
  }
  return result;
}

export const waitingForInitiative = () =>
  typedProblem(
    403,
    problemTypes.initiativeAccessRequired,
    "You are waiting for initiative access.",
  );

export function initiativeAccessDto(
  member: Member,
  row: InitiativeScopeNode,
  policy: InitiativePolicy,
) {
  const grant = policy.grants.get(row.id);
  if (!grant) return undefined;
  const legacyOwner = policy.mode === "organisation" && member.id === row.ownerId;
  const admin = isAdministrator(member);
  return {
    role: grant.role,
    source: grant.source,
    fromInitiativeId:
      grant.fromInitiativeId && policy.grants.has(grant.fromInitiativeId)
        ? grant.fromInitiativeId
        : null,
    canEditWork:
      !grant.archived && (grant.role === "owner" || grant.role === "contributor" || !grant.role),
    canManageSettings: !grant.archived && (admin || legacyOwner),
    canManageMembers: !grant.archived && admin,
    canTransferOwnership: !grant.archived && (admin || legacyOwner),
  };
}

const requireContributor = Effect.fnUntraced(function* (
  target: "project" | "initiative",
  grant: Pick<ProjectGrant, "role" | "archived"> | undefined,
) {
  if (!grant)
    return yield* Effect.fail(
      problem(404, target === "project" ? "Project not found." : "Initiative not found."),
    );
  if (grant.role === "viewer")
    return yield* Effect.fail(
      problem(403, `Contributing to this ${target} requires Contributor access.`),
    );
  if (grant.archived)
    return yield* Effect.fail(problem(409, "Unarchive the initiative branch before editing."));
});

export function requireProjectContributor(
  policy: InitiativePolicy | null,
  project: ProjectScopeTarget,
) {
  return Effect.gen(function* () {
    if (policy) yield* requireContributor("project", projectGrant(policy, project));
  });
}

/** Bind reads to the caller's snapshot or write transaction, not the request's root connection. */
export function initiativeAuthorisation(reads: InitiativePolicyReads) {
  const mode = Effect.fnUntraced(function* ({ organisationId }: Pick<Member, "organisationId">) {
    const result = yield* reads.mode(organisationId);
    return result ?? (yield* Effect.fail(problem(404, "Organisation not found.")));
  });

  const load = Effect.fnUntraced(function* (
    member: InitiativeCaller,
    knownRows?: ReadonlyMap<string, InitiativeScopeNode>,
    knownMode?: InitiativeAccessMode,
  ) {
    const accessMode = knownMode ?? (yield* mode(member));
    const narrow = accessMode === "scoped" && !isAdministrator(member);
    const joined = !knownRows || narrow ? yield* reads.nodes(member, narrow) : [];
    const rows = knownRows ?? new Map(joined.map(({ role: _role, ...row }) => [row.id, row]));
    const roles = new Map(joined.flatMap(({ id, role }) => (role ? [[id, role] as const] : [])));
    const grants = initiativeAccess(rows, member, roles, accessMode);
    const projectGrants = resolveProjectGrants(
      rows,
      narrow && !member.agentRank
        ? yield* reads.projectMemberships(member.organisationId, [member.id])
        : [],
    );
    return {
      mode: accessMode,
      rows,
      grants,
      projectGrants,
      waiting: narrow && grants.size === 0 && projectGrants.size === 0,
    } satisfies InitiativePolicy;
  });

  const scoped = Effect.fnUntraced(function* (member: InitiativeCaller) {
    if (isAdministrator(member) || (yield* mode(member)) !== "scoped") return null;
    return yield* load(member, undefined, "scoped");
  });

  const currentActor = Effect.fnUntraced(function* <M extends InitiativeCaller>(member: M) {
    const current = yield* reads.actor(member);
    if (!current?.active) return yield* Effect.fail(problem(403, "This membership is inactive."));
    return {
      ...member,
      ...current,
      role: current.agentRank
        ? ("member" as const)
        : requestRole(current, {
            roleSource: member.roleSource ?? "provisioned",
            tokenGrant: member.tokenGrant ?? null,
          }),
    };
  });

  const usersInScope = Effect.fnUntraced(function* (
    organisationId: string,
    rows: ReadonlyMap<string, InitiativeScopeNode>,
    people: readonly Member[],
    initiativeIds: ReadonlySet<string>,
    unplacedProject = false,
    contributor = false,
    projects: readonly ProjectScopeTarget[] = [],
  ) {
    if (!people.length) return new Set<string>();
    const memberships = yield* reads.memberships(
      organisationId,
      people.map(({ id }) => id),
    );
    const byUser = Map.groupBy(memberships, ({ userId }) => userId);
    const projectRows = projects.length
      ? yield* reads.projectMemberships(
          organisationId,
          people.map(({ id }) => id),
        )
      : [];
    const byProjectUser = Map.groupBy(projectRows, ({ userId }) => userId);
    const allowed = people.filter((person) => {
      // An administrator by token still has to present that token to read work.
      const caller = person.tokenRole ? { ...person, role: person.tokenRole } : person;
      if (isAdministrator(caller))
        return unplacedProject || initiativeIds.size > 0 || projects.length > 0;
      const direct = new Map(
        (byUser.get(person.id) ?? []).map(({ initiativeId, role }) => [initiativeId, role]),
      );
      const grants = initiativeAccess(rows, caller, direct, "scoped");
      const usable = (grant: ProjectGrant | undefined) =>
        grant !== undefined && (!contributor || (!grant.archived && grant.role !== "viewer"));
      const projectGrants = resolveProjectGrants(
        rows,
        person.agentRank ? [] : (byProjectUser.get(person.id) ?? []),
      );
      return (
        [...initiativeIds].some((id) => usable(grants.get(id))) ||
        projects.some(
          ({ id, initiativeId }) =>
            initiativeId !== null && usable(projectGrants.get(id) ?? grants.get(initiativeId)),
        )
      );
    });
    return new Set(allowed.map(({ id }) => id));
  });

  const requirePeople = Effect.fnUntraced(function* (
    member: Member,
    project: ProjectScopeTarget,
    people: readonly Member[],
  ) {
    if (!people.length || (yield* mode(member)) !== "scoped") return;
    const { rows } = yield* load(member, undefined, "scoped");
    const allowed = yield* usersInScope(
      member.organisationId,
      rows,
      people,
      new Set(),
      !project.initiativeId,
      false,
      [project],
    );
    if (allowed.size !== people.length)
      return yield* Effect.fail(
        problem(400, "The selected owner or assignee cannot access this project."),
      );
  });

  const requireAdmin = Effect.fnUntraced(function* (member: Member) {
    if ((yield* mode(member)) === "scoped" && !isAdministrator(yield* currentActor(member)))
      return yield* Effect.fail(
        problem(403, "This operation requires a human organisation administrator."),
      );
  });

  const currentScopedActor = Effect.fnUntraced(function* <M extends InitiativeCaller>(member: M) {
    return (yield* mode(member)) === "scoped" ? yield* currentActor(member) : member;
  });

  const requireProjectWrite = Effect.fnUntraced(function* (
    member: Member,
    project: ProjectScopeTarget,
  ) {
    if ((yield* mode(member)) !== "scoped") return member;
    const actor = yield* currentActor(member);
    if (project.initiativeId || !isAdministrator(actor))
      yield* requireProjectContributor(yield* load(actor, undefined, "scoped"), project);
    return actor;
  });

  const requireInitiativeWrite = Effect.fnUntraced(function* (member: Member, id: string) {
    const actor = yield* currentScopedActor(member);
    yield* requireContributor("initiative", (yield* load(actor)).grants.get(id));
    return actor;
  });

  /** The access mode, with the caller's policy where that mode limits what they see. */
  const callerAccess = Effect.fnUntraced(function* (member: InitiativeCaller) {
    const accessMode = yield* mode(member);
    const limited = accessMode === "scoped" && !isAdministrator(member);
    return {
      mode: accessMode,
      policy: limited ? yield* load(member, undefined, accessMode) : null,
    };
  });

  const profile = Effect.fnUntraced(function* (
    member: Member,
    knownAccess?: Effect.Success<ReturnType<typeof callerAccess>>,
  ) {
    const { mode: accessMode, policy } = knownAccess ?? (yield* callerAccess(member));
    const waiting = policy?.waiting ?? false;
    return {
      ...publicProfile(member),
      features: [
        "initiativeMembershipRoles",
        "projectMembershipRoles",
        "decisionLifecycle",
        "issueThreadArchive",
        "fleetOfferRotation",
        "projectEvidence",
        "projectEvidenceMediaPrecondition",
        ...(member.agentRank ? [] : ["fleetAccess"]),
        "globalSearch",
        "documents",
        "documentHomes",
        "documentNesting",
        "documentTemplates",
        "documentFavourites",
        "documentIssueLinks",
        "issueDocuments",
        "documentComments",
        "documentReviews",
        "documentTransfer",
        "peopleByProjects",
      ],
      initiativeAccessMode: accessMode,
      accessStatus: waiting ? ("waitingForInitiative" as const) : ("available" as const),
    };
  });

  return {
    mode,
    load,
    scoped,
    currentActor,
    currentScopedActor,
    usersInScope,
    requirePeople,
    requireAdmin,
    requireProjectWrite,
    requireInitiativeWrite,
    callerAccess,
    profile,
  };
}
