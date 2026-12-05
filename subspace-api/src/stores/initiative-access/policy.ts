import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { isAdministrator, publicProfile, requestRole, type Member } from "../../identity";
import { initiativeAccess, type InitiativeScopeNode } from "../../initiative-access";
import type { InitiativeMemberRole } from "../../initiative-contract";
import { problem, problemTypes, typedProblem } from "../../problems";

export type InitiativeAccessMode = "organisation" | "scoped";
type Role = typeof InitiativeMemberRole.Type;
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
  readonly actor: (member: InitiativeCaller) => Query<Member | undefined>;
}

export interface InitiativePolicy {
  readonly mode: InitiativeAccessMode;
  readonly rows: ReadonlyMap<string, InitiativeScopeNode>;
  readonly grants: ReturnType<typeof initiativeAccess>;
  readonly waiting: boolean;
}

export function visibleProject(policy: InitiativePolicy | null, initiativeId: string | null) {
  return !policy || (initiativeId !== null && policy.grants.has(initiativeId));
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

export function requireProjectContributor(
  policy: InitiativePolicy | null,
  project: { initiativeId: string | null },
) {
  return Effect.gen(function* () {
    if (!policy) return;
    const access = project.initiativeId ? policy.grants.get(project.initiativeId) : undefined;
    if (!access) return yield* Effect.fail(problem(404, "Project not found."));
    if (access.role === "viewer")
      return yield* Effect.fail(
        problem(403, "Contributing to this project requires Contributor access."),
      );
    if (access.archived)
      return yield* Effect.fail(problem(409, "Unarchive the initiative branch before editing."));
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
    return {
      mode: accessMode,
      rows,
      grants,
      waiting: narrow && grants.size === 0,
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
  ) {
    if (!people.length) return new Set<string>();
    const memberships = yield* reads.memberships(
      organisationId,
      people.map(({ id }) => id),
    );
    const byUser = Map.groupBy(memberships, ({ userId }) => userId);
    const allowed = people.filter((person) => {
      // An administrator by token still has to present that token to read work.
      const caller = person.tokenRole ? { ...person, role: person.tokenRole } : person;
      if (isAdministrator(caller)) return unplacedProject || initiativeIds.size > 0;
      const direct = new Map(
        (byUser.get(person.id) ?? []).map(({ initiativeId, role }) => [initiativeId, role]),
      );
      const grants = initiativeAccess(rows, caller, direct, "scoped");
      return [...initiativeIds].some((id) => {
        const grant = grants.get(id);
        return grant && (!contributor || (!grant.archived && grant.role !== "viewer"));
      });
    });
    return new Set(allowed.map(({ id }) => id));
  });

  const requirePeople = Effect.fnUntraced(function* (
    member: Member,
    initiativeId: string | null,
    people: readonly Member[],
  ) {
    if (!people.length || (yield* mode(member)) !== "scoped") return;
    const { rows } = yield* load(member, undefined, "scoped");
    const allowed = yield* usersInScope(
      member.organisationId,
      rows,
      people,
      new Set(initiativeId ? [initiativeId] : []),
      !initiativeId,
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
    project: { initiativeId: string | null },
  ) {
    if ((yield* mode(member)) !== "scoped") return member;
    const actor = yield* currentActor(member);
    if (project.initiativeId || !isAdministrator(actor))
      yield* requireProjectContributor(yield* load(actor, undefined, "scoped"), project);
    return actor;
  });

  const profile = Effect.fnUntraced(function* (member: Member) {
    const accessMode = yield* mode(member);
    const waiting =
      accessMode === "scoped" &&
      !isAdministrator(member) &&
      (yield* load(member, undefined, accessMode)).waiting;
    return {
      ...publicProfile(member),
      features: ["initiativeMembershipRoles", "decisionLifecycle", "fleetOfferRotation"],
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
    profile,
  };
}
