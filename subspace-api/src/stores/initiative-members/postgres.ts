import { and, asc, eq, gt, inArray, isNull, notExists, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { lockInitiativeWrites } from "../../organisation-lock";
import { initiativeMemberships, initiatives, memberActivity, users } from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import type { RosterEdits, RosterStore } from "./contract";

const repeatableRead = { isolationLevel: "repeatable read", accessMode: "read only" } as const;

export function rosterEditsPostgres(tx: EffectPgDatabase): RosterEdits {
  const scope = (organisationId: string, initiativeId: string, userId?: string) =>
    and(
      eq(initiativeMemberships.organisationId, organisationId),
      eq(initiativeMemberships.initiativeId, initiativeId),
      userId === undefined ? undefined : eq(initiativeMemberships.userId, userId),
    );
  return {
    actor: (organisationId, userId) =>
      tx
        .select({
          role: users.role,
          tokenRole: users.tokenRole,
          agentRank: users.agentRank,
          active: users.active,
        })
        .from(users)
        .where(and(eq(users.organisationId, organisationId), eq(users.id, userId)))
        .pipe(Effect.map(([row]) => row)),
    initiative: (organisationId, id) =>
      tx
        .select()
        .from(initiatives)
        .where(and(eq(initiatives.organisationId, organisationId), eq(initiatives.id, id)))
        .pipe(Effect.map(([row]) => row)),
    roster: (organisationId, initiativeId, after, take) =>
      tx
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
            scope(organisationId, initiativeId),
            after === undefined ? undefined : gt(initiativeMemberships.userId, after),
          ),
        )
        .orderBy(asc(initiativeMemberships.userId))
        .limit(take),
    membership: (organisationId, initiativeId, userId) =>
      tx
        .select({ role: initiativeMemberships.role })
        .from(initiativeMemberships)
        .where(scope(organisationId, initiativeId, userId))
        .pipe(Effect.map(([row]) => row?.role)),
    activeUser: (organisationId, userId) =>
      tx
        .select({ userId: users.id, displayName: users.displayName })
        .from(users)
        .where(
          and(
            eq(users.organisationId, organisationId),
            eq(users.id, userId),
            eq(users.active, true),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    upsertMembership: (organisationId, initiativeId, userId, role) =>
      tx
        .insert(initiativeMemberships)
        .values({ organisationId, initiativeId, userId, role })
        .onConflictDoUpdate({
          target: [
            initiativeMemberships.organisationId,
            initiativeMemberships.initiativeId,
            initiativeMemberships.userId,
          ],
          set: { role },
        })
        .pipe(Effect.asVoid),
    deleteMembership: (organisationId, initiativeId, userId) =>
      tx
        .delete(initiativeMemberships)
        .where(scope(organisationId, initiativeId, userId))
        .pipe(Effect.asVoid),
    setVersion: (organisationId, id, version) =>
      tx
        .update(initiatives)
        .set({ version, updatedAt: sql`now()` })
        .where(and(eq(initiatives.organisationId, organisationId), eq(initiatives.id, id)))
        .pipe(Effect.asVoid),
    audit: (actor, fields) => recordAuditPostgres(tx, actor, fields).pipe(Effect.asVoid),
    people: (organisationId, withoutAccess) =>
      tx
        .select({
          id: users.id,
          displayName: users.displayName,
          username: users.username,
          email: users.email,
          lastActiveAt: memberActivity.lastActiveAt,
          key: sql<string>`(lower(${users.displayName}) || ':' || ${users.id}::text)`,
        })
        .from(users)
        .leftJoin(
          memberActivity,
          and(
            eq(memberActivity.organisationId, users.organisationId),
            eq(memberActivity.userId, users.id),
          ),
        )
        .where(
          and(
            eq(users.organisationId, organisationId),
            eq(users.active, true),
            isNull(users.agentRank),
            withoutAccess
              ? notExists(
                  tx
                    .select({ one: sql`1` })
                    .from(initiativeMemberships)
                    .where(
                      and(
                        eq(initiativeMemberships.organisationId, organisationId),
                        eq(initiativeMemberships.userId, users.id),
                      ),
                    ),
                )
              : undefined,
            withoutAccess
              ? notExists(
                  tx
                    .select({ one: sql`1` })
                    .from(initiatives)
                    .where(
                      and(
                        eq(initiatives.organisationId, organisationId),
                        eq(initiatives.ownerId, users.id),
                      ),
                    ),
                )
              : undefined,
          ),
        ),
    personMemberships: (organisationId, userIds) =>
      tx
        .select({
          userId: initiativeMemberships.userId,
          initiativeId: initiativeMemberships.initiativeId,
          role: initiativeMemberships.role,
        })
        .from(initiativeMemberships)
        .where(
          and(
            eq(initiativeMemberships.organisationId, organisationId),
            inArray(initiativeMemberships.userId, [...userIds]),
          ),
        )
        .orderBy(asc(initiativeMemberships.initiativeId)),
    personOwnerships: (organisationId, userIds) =>
      tx
        .select({ userId: initiatives.ownerId, id: initiatives.id })
        .from(initiatives)
        .where(
          and(
            eq(initiatives.organisationId, organisationId),
            inArray(initiatives.ownerId, [...userIds]),
          ),
        )
        .orderBy(asc(initiatives.id)),
  };
}

/**
 * The PostgreSQL roster store. A read takes a repeatable-read snapshot. A write locks the
 * organisation's row before its first read, which serialises it with the other initiative writes.
 */
export function rosterStorePostgres(db: EffectPgDatabase): RosterStore {
  return {
    transaction: (work, organisationId, kind) =>
      kind === "read"
        ? db.transaction((tx) => work(rosterEditsPostgres(tx)), repeatableRead)
        : db.transaction((tx) =>
            Effect.andThen(lockInitiativeWrites(tx, organisationId), work(rosterEditsPostgres(tx))),
          ),
  };
}
