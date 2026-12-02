import { and, eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database } from "./db";
import { isAdministrator, publicProfile, type Member } from "./identity";
import { initiativeAccess, type InitiativeScopeNode } from "./initiative-access";
import { problem, problemTypes, typedProblem } from "./problems";
import { initiativeMemberships, initiatives, organisations } from "./schema";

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
    const rows =
      knownRows ??
      new Map(
        (yield* db
          .select({
            id: initiatives.id,
            ownerId: initiatives.ownerId,
            parentId: initiatives.parentId,
            fleetId: initiatives.fleetId,
            archived: initiatives.archived,
          })
          .from(initiatives)
          .where(eq(initiatives.organisationId, member.organisationId))).map((row) => [
          row.id,
          row,
        ]),
      );
    const roles =
      mode === "scoped" && !isAdministrator(member)
        ? yield* db
            .select({
              initiativeId: initiativeMemberships.initiativeId,
              role: initiativeMemberships.role,
            })
            .from(initiativeMemberships)
            .where(
              and(
                eq(initiativeMemberships.organisationId, member.organisationId),
                eq(initiativeMemberships.userId, member.id),
              ),
            )
        : [];
    const grants = initiativeAccess(
      rows,
      member,
      new Map(roles.map(({ initiativeId, role }) => [initiativeId, role])),
      mode,
    );
    return { mode, grants, waiting: mode === "scoped" && !isAdministrator(member) && !grants.size };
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
      features: [] as string[],
      initiativeAccessMode: mode,
      accessStatus: waiting ? ("waitingForInitiative" as const) : ("available" as const),
    };
  });
}
