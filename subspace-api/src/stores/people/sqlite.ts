import { and, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { agentCredentials, serviceAgents, users } from "../../db/sqlite-schema";
import type { CallerRecheck, PeopleLookup } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

export function peopleLookupSqlite(db: Pick<SqliteDatabase, "select">): PeopleLookup {
  return (organisationId, memberId) =>
    db
      .select()
      .from(users)
      .where(
        and(
          eq(users.organisationId, organisationId),
          eq(users.id, memberId),
          isNull(users.agentRank),
        ),
      )
      .pipe(Effect.map(([row]) => row));
}

/** The caller's BEGIN IMMEDIATE transaction serialises these reads and its subsequent writes. */
export function callerRecheckSqlite(tx: SqliteTransaction): CallerRecheck {
  return {
    membership: (organisationId, memberId) =>
      tx
        .select({ active: users.active, role: users.role, tokenRole: users.tokenRole })
        .from(users)
        .where(and(eq(users.organisationId, organisationId), eq(users.id, memberId)))
        .pipe(Effect.map(([row]) => row)),
    credentialActive: (id) =>
      tx
        .select({ id: agentCredentials.id })
        .from(agentCredentials)
        .where(and(eq(agentCredentials.id, id), isNull(agentCredentials.revokedAt)))
        .pipe(Effect.map(([row]) => Boolean(row))),
    serviceGrant: (organisationId, userId) =>
      tx
        .select({
          projectId: serviceAgents.projectId,
          assigneeId: serviceAgents.assigneeId,
          enrolledById: serviceAgents.createdById,
        })
        .from(serviceAgents)
        .where(
          and(
            eq(serviceAgents.organisationId, organisationId.toLowerCase()),
            eq(serviceAgents.userId, userId.toLowerCase()),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
  };
}
