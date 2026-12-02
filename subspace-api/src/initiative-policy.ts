import { and, eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database } from "./db";
import { isAdministrator, publicProfile, requestRole, type Member } from "./identity";
import { initiativeAccess, type InitiativeScopeNode } from "./initiative-access";
import { problem, problemTypes, typedProblem } from "./problems";
import {
  initiativeMemberships,
  initiatives,
  issues,
  organisations,
  projects,
  users,
} from "./schema";

type Db = (typeof Database)["Service"];
type Mode = typeof organisations.$inferSelect.initiativeAccessMode;

export function initiativeMode(db: Db, member: Pick<Member, "organisationId">) {
  return db
    .select({ mode: organisations.initiativeAccessMode })
    .from(organisations)
    .where(eq(organisations.id, member.organisationId))
    .pipe(
      Effect.flatMap(([scope]) =>
        scope ? Effect.succeed(scope.mode) : Effect.fail(problem(404, "Organisation not found.")),
      ),
    );
}

export function loadInitiativePolicy(
  db: Db,
  member: Member,
  knownRows?: ReadonlyMap<string, InitiativeScopeNode>,
  knownMode?: Mode,
) {
  return Effect.gen(function* () {
    const mode = knownMode ?? (yield* initiativeMode(db, member));
    const narrow = mode === "scoped" && !isAdministrator(member);
    const joined =
      !knownRows || narrow
        ? yield* db
            .select({
              id: initiatives.id,
              ownerId: initiatives.ownerId,
              parentId: initiatives.parentId,
              fleetId: initiatives.fleetId,
              archived: initiatives.archived,
              role: initiativeMemberships.role,
            })
            .from(initiatives)
            .leftJoin(
              initiativeMemberships,
              and(
                eq(initiativeMemberships.organisationId, initiatives.organisationId),
                eq(initiativeMemberships.initiativeId, initiatives.id),
                eq(initiativeMemberships.userId, member.id),
                narrow ? undefined : sql`false`,
              ),
            )
            .where(eq(initiatives.organisationId, member.organisationId))
        : [];
    const rows = knownRows ?? new Map(joined.map(({ role: _role, ...row }) => [row.id, row]));
    const roles = new Map(joined.flatMap(({ id, role }) => (role ? [[id, role] as const] : [])));
    const grants = initiativeAccess(rows, member, roles, mode);
    return {
      mode,
      rows,
      grants,
      waiting: mode === "scoped" && !isAdministrator(member) && !grants.size,
    };
  });
}

export type InitiativePolicy = Effect.Success<ReturnType<typeof loadInitiativePolicy>>;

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
  const admin = isAdministrator(member);
  const legacyOwner = policy.mode === "organisation" && member.id === row.ownerId;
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

/** Legacy mode and human admins use the existing organisation-wide project authority. */
export function scopedInitiativePolicy(db: Db, member: Member) {
  return Effect.gen(function* () {
    if (isAdministrator(member)) return null;
    const mode = yield* initiativeMode(db, member);
    return mode === "scoped" ? yield* loadInitiativePolicy(db, member, undefined, mode) : null;
  });
}

export function visibleProjectFilter(
  policy: InitiativePolicy | null,
  initiativeId: typeof import("./schema").projects.initiativeId,
) {
  if (!policy) return undefined;
  const ids = [...policy.grants.keys()];
  return ids.length ? inArray(initiativeId, ids) : sql`false`;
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

export function readableProjectIds(db: Db, member: Member, policy: InitiativePolicy | null) {
  return db
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.organisationId, member.organisationId),
        visibleProjectFilter(policy, projects.initiativeId),
      ),
    );
}

export function readableIssueIds(db: Db, member: Member, policy: InitiativePolicy | null) {
  return db
    .select({ id: issues.id })
    .from(issues)
    .where(
      and(
        eq(issues.organisationId, member.organisationId),
        policy ? inArray(issues.projectId, readableProjectIds(db, member, policy)) : undefined,
      ),
    );
}

export function usersInInitiativeScope(
  db: Db,
  organisationId: string,
  rows: ReadonlyMap<string, InitiativeScopeNode>,
  people: readonly Member[],
  initiativeIds: ReadonlySet<string>,
  unplacedProject = false,
  contributor = false,
) {
  return Effect.gen(function* () {
    if (!people.length) return new Set<string>();
    const memberships = yield* db
      .select({
        userId: initiativeMemberships.userId,
        initiativeId: initiativeMemberships.initiativeId,
        role: initiativeMemberships.role,
      })
      .from(initiativeMemberships)
      .where(
        and(
          eq(initiativeMemberships.organisationId, organisationId),
          inArray(
            initiativeMemberships.userId,
            people.map(({ id }) => id),
          ),
        ),
      );
    const byUser = Map.groupBy(memberships, ({ userId }) => userId);
    const allowed = people.filter((person) => {
      // A token-based administrator must still present that token when reading work.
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
}

export function requireProjectPeople(
  db: Db,
  member: Member,
  initiativeId: string | null,
  people: readonly Member[],
) {
  return Effect.gen(function* () {
    if (!people.length || (yield* initiativeMode(db, member)) !== "scoped") return;
    const policy = yield* loadInitiativePolicy(db, member, undefined, "scoped");
    const allowed = yield* usersInInitiativeScope(
      db,
      member.organisationId,
      policy.rows,
      people,
      new Set(initiativeId ? [initiativeId] : []),
      !initiativeId,
    );
    if (allowed.size !== people.length)
      return yield* Effect.fail(
        problem(400, "The selected owner or assignee cannot access this project."),
      );
  });
}

export function requireScopedAdmin(db: Db, member: Member) {
  return Effect.gen(function* () {
    if (
      (yield* initiativeMode(db, member)) === "scoped" &&
      !isAdministrator(yield* currentInitiativeActor(db, member))
    )
      return yield* Effect.fail(
        problem(403, "This operation requires a human organisation administrator."),
      );
  });
}

/** Re-read the actor while holding the same organisation lock as membership and fleet writes. */
export function currentInitiativeActor(db: Db, member: Member) {
  return Effect.gen(function* () {
    const [current] = yield* db
      .select()
      .from(users)
      .where(and(eq(users.organisationId, member.organisationId), eq(users.id, member.id)));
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
}

export function currentScopedActor(db: Db, member: Member) {
  return Effect.gen(function* () {
    return (yield* initiativeMode(db, member)) === "scoped"
      ? yield* currentInitiativeActor(db, member)
      : member;
  });
}

export function requireProjectWrite(
  db: Db,
  member: Member,
  project: { initiativeId: string | null },
) {
  return Effect.gen(function* () {
    if ((yield* initiativeMode(db, member)) !== "scoped") return member;
    const actor = yield* currentInitiativeActor(db, member);
    if (project.initiativeId || !isAdministrator(actor))
      yield* requireProjectContributor(
        yield* loadInitiativePolicy(db, actor, undefined, "scoped"),
        project,
      );
    return actor;
  });
}

export function initiativeProfile(member: Member) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const mode = yield* initiativeMode(db, member);
    const waiting =
      mode === "scoped" &&
      !isAdministrator(member) &&
      (yield* loadInitiativePolicy(db, member, undefined, mode)).waiting;
    return {
      ...publicProfile(member),
      features: ["initiativeMembershipRoles"],
      initiativeAccessMode: mode,
      accessStatus: waiting ? ("waitingForInitiative" as const) : ("available" as const),
    };
  });
}
