import { and, asc, eq, gt, sql } from "drizzle-orm";
import { Effect } from "effect";
import { recordAudit } from "./audit";
import { Database } from "./db";
import { isAdministrator, requestRole, type Member } from "./identity";
import { lockInitiativeWrites } from "./organisation-lock";
import { cursorAfter, cursorAnchor } from "./paging";
import { problem } from "./problems";
import { initiativeMemberships, initiatives, users } from "./schema";
import { isUuid } from "./validation";

type Db = (typeof Database)["Service"];
type MembershipRole = typeof initiativeMemberships.$inferSelect.role;
type Page = { limit?: number; cursor?: string };

const adminRequired = () => problem(403, "Initiative membership requires a human administrator.");

export function requireInitiativeAdmin(db: Db, member: Member) {
  return Effect.gen(function* () {
    if (!isAdministrator(member)) return yield* Effect.fail(adminRequired());
    const [current] = yield* db
      .select({
        role: users.role,
        tokenRole: users.tokenRole,
        agentRank: users.agentRank,
        active: users.active,
      })
      .from(users)
      .where(and(eq(users.organisationId, member.organisationId), eq(users.id, member.id)));
    if (
      !current?.active ||
      current.agentRank ||
      requestRole(current, {
        roleSource: member.roleSource ?? "provisioned",
        tokenGrant: member.tokenGrant ?? null,
      }) !== "admin"
    )
      return yield* Effect.fail(adminRequired());
  });
}

const initiativeWhere = (member: Member, id: string) =>
  and(eq(initiatives.organisationId, member.organisationId), eq(initiatives.id, id));

const membershipWhere = (member: Member, initiativeId: string) =>
  and(
    eq(initiativeMemberships.organisationId, member.organisationId),
    eq(initiativeMemberships.initiativeId, initiativeId),
  );

function initiativeRow(db: Db, member: Member, id: string) {
  return Effect.gen(function* () {
    const [row] = yield* db.select().from(initiatives).where(initiativeWhere(member, id));
    if (!row) return yield* Effect.fail(problem(404, "Initiative not found."));
    return row;
  });
}

function requireActiveBranch(db: Db, member: Member, initiative: typeof initiatives.$inferSelect) {
  return Effect.gen(function* () {
    let row = initiative;
    for (let depth = 1; depth <= 5; depth += 1) {
      if (row.archived)
        return yield* Effect.fail(problem(409, "Unarchive the initiative branch before editing."));
      if (row.parentId === null) return;
      row = yield* initiativeRow(db, member, row.parentId);
    }
    return yield* Effect.fail(problem(409, "The initiative ancestry is invalid."));
  });
}

export function recordInitiativeMembership(
  db: Db,
  member: Member,
  initiativeId: string,
  userId: string,
  from: MembershipRole | null,
  to: MembershipRole | null,
  version: number,
) {
  const action =
    from === null
      ? "initiative.memberAdded"
      : to === null
        ? "initiative.memberRemoved"
        : "initiative.memberRoleChanged";
  return recordAudit(db, member, {
    action,
    entityType: "initiative",
    entityId: initiativeId,
    summary: "Initiative membership changed.",
    changes: { userId, from, to, version },
  });
}

export function listInitiativeMembers(member: Member, initiativeId: string, query: Page) {
  return Effect.gen(function* () {
    const db = yield* Database;
    return yield* db.transaction(
      (tx) =>
        Effect.gen(function* () {
          yield* requireInitiativeAdmin(tx, member);
          const { id, ownerId, version } = yield* initiativeRow(tx, member, initiativeId);
          const filter = { organisationId: member.organisationId, initiativeId: id, version };
          const after = yield* cursorAnchor(filter, query.cursor);
          if (after !== undefined && !isUuid(after))
            return yield* Effect.fail(problem(400, "The cursor has an invalid membership key."));
          const limit = query.limit ?? 50;
          const rows = yield* tx
            .select({
              userId: initiativeMemberships.userId,
              role: initiativeMemberships.role,
              displayName: users.displayName,
            })
            .from(initiativeMemberships)
            .innerJoin(
              users,
              and(
                eq(users.id, initiativeMemberships.userId),
                eq(users.organisationId, initiativeMemberships.organisationId),
              ),
            )
            .where(
              and(
                membershipWhere(member, id),
                after === undefined ? undefined : gt(initiativeMemberships.userId, after),
              ),
            )
            .orderBy(asc(initiativeMemberships.userId))
            .limit(limit + 1);
          const items = rows.slice(0, limit);
          const last = items.at(-1);
          return {
            ownerId,
            version,
            items,
            nextCursor: last && rows.length > limit ? cursorAfter(filter, last.userId) : null,
          };
        }),
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  });
}

export function changeInitiativeMember(
  member: Member,
  initiativeId: string,
  userId: string,
  version: number,
  role: MembershipRole | null,
) {
  return Effect.gen(function* () {
    if (!isAdministrator(member)) return yield* Effect.fail(adminRequired());
    const targetUserId = userId.toLowerCase();
    const db = yield* Database;
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        yield* lockInitiativeWrites(tx, member.organisationId);
        yield* requireInitiativeAdmin(tx, member);
        const row = yield* initiativeRow(tx, member, initiativeId);
        if (row.version !== version) {
          return yield* Effect.fail(problem(409, "The initiative version is stale.", row.version));
        }
        yield* requireActiveBranch(tx, member, row);
        const scope = and(
          membershipWhere(member, row.id),
          eq(initiativeMemberships.userId, targetUserId),
        );
        const [prior] = yield* tx
          .select({ role: initiativeMemberships.role })
          .from(initiativeMemberships)
          .where(scope);
        const from = prior?.role ?? null;
        const [person] =
          role === null
            ? []
            : yield* tx
                .select({ userId: users.id, displayName: users.displayName })
                .from(users)
                .where(
                  and(
                    eq(users.organisationId, member.organisationId),
                    eq(users.id, targetUserId),
                    eq(users.active, true),
                  ),
                );
        if (role !== null && !person) {
          return yield* Effect.fail(
            problem(400, "Membership requires an active organisation member."),
          );
        }
        const result = {
          initiativeId: row.id,
          version,
          member: role === null || !person ? null : { ...person, role },
        };
        if (from === role) return result;
        if (version === 2147483647)
          return yield* Effect.fail(
            problem(409, "The initiative version limit is reached.", version),
          );
        if (role === null) {
          yield* tx.delete(initiativeMemberships).where(scope);
        } else {
          yield* tx
            .insert(initiativeMemberships)
            .values({
              organisationId: member.organisationId,
              initiativeId: row.id,
              userId: targetUserId,
              role,
            })
            .onConflictDoUpdate({
              target: [
                initiativeMemberships.organisationId,
                initiativeMemberships.initiativeId,
                initiativeMemberships.userId,
              ],
              set: { role },
            });
        }
        const nextVersion = version + 1;
        yield* tx
          .update(initiatives)
          .set({ version: nextVersion, updatedAt: sql`now()` })
          .where(initiativeWhere(member, row.id));
        yield* recordInitiativeMembership(
          tx,
          member,
          row.id,
          targetUserId,
          from,
          role,
          nextVersion,
        );
        return { ...result, version: nextVersion };
      }),
    );
  });
}
