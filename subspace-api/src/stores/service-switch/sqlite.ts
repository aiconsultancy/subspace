import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import {
  agentCredentials,
  auditLogs,
  organisations,
  serviceAgents,
  serviceIdentitySwitch,
  users,
} from "../../db/sqlite-schema";
import type { ServiceSwitchStore } from "./policy";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

/** Whether service identities are enabled; the caller's BEGIN IMMEDIATE holds the write lock. */
export const serviceSwitchOnSqlite = (tx: Pick<SqliteDatabase, "select">) =>
  tx
    .select({ enabled: serviceIdentitySwitch.enabled })
    .from(serviceIdentitySwitch)
    .where(eq(serviceIdentitySwitch.id, 1))
    .pipe(Effect.map(([row]) => row?.enabled === true));

/**
 * Lets this transaction reactivate one service identity (`postgres.ts`): a mark the database's
 * trigger consumes when the agent row becomes active, inside the same transaction.
 */
export const markServiceReactivationSqlite = (tx: Pick<SqliteTransaction, "run">, userId: string) =>
  Effect.asVoid(
    tx.run(
      sql`insert or replace into service_lifecycle_marks (user_id) values (${userId.toLowerCase()})`,
    ),
  );

/** The SQLite switch command (`policy.ts`), in the caller's BEGIN IMMEDIATE transaction. */
export function serviceSwitchStoreSqlite(tx: SqliteTransaction): ServiceSwitchStore {
  const serviceIds = tx.select({ id: serviceAgents.userId }).from(serviceAgents);
  return {
    available: () =>
      tx
        .select({ name: sql<string>`name` })
        .from(sql`sqlite_master`)
        .where(sql`type = 'table' and name = 'service_identity_switch'`)
        .pipe(Effect.map((rows) => rows.length > 0)),
    enabled: () => serviceSwitchOnSqlite(tx),
    // BEGIN IMMEDIATE already holds the database's one write lock.
    lockSwitch: () =>
      tx
        .select({ enabled: serviceIdentitySwitch.enabled })
        .from(serviceIdentitySwitch)
        .where(eq(serviceIdentitySwitch.id, 1))
        .pipe(Effect.map(([row]) => row?.enabled)),
    lockOrganisations: () => Effect.void,
    set: (enabled, at) =>
      tx
        .update(serviceIdentitySwitch)
        .set({ enabled, changedAt: at })
        .where(eq(serviceIdentitySwitch.id, 1))
        .returning({ id: serviceIdentitySwitch.id })
        .pipe(Effect.map((rows) => rows.length)),
    identities: () =>
      tx
        .select({ organisationId: users.organisationId, id: users.id, active: users.active })
        .from(users)
        .innerJoin(
          serviceAgents,
          and(
            eq(serviceAgents.organisationId, users.organisationId),
            eq(serviceAgents.userId, users.id),
          ),
        )
        .orderBy(users.organisationId, users.id),
    organisations: () =>
      tx
        .select({ id: organisations.id })
        .from(organisations)
        .orderBy(organisations.id)
        .pipe(Effect.map((rows) => rows.map(({ id }) => id))),
    deactivate: (at) =>
      tx
        .update(users)
        .set({
          active: false,
          deactivatedAt: at,
          deactivatedById: null,
          version: sql`${users.version} + 1`,
          updatedAt: at,
        })
        .where(and(inArray(users.id, serviceIds), eq(users.active, true)))
        .returning({ organisationId: users.organisationId, id: users.id }),
    revokeKeys: (at) =>
      tx
        .update(agentCredentials)
        .set({ revokedAt: at, revokedById: null })
        .where(
          and(inArray(agentCredentials.userId, serviceIds), isNull(agentCredentials.revokedAt)),
        )
        .returning({
          organisationId: agentCredentials.organisationId,
          id: agentCredentials.id,
          userId: agentCredentials.userId,
          fingerprint: agentCredentials.fingerprint,
        }),
    activeKeys: () =>
      tx
        .select({ id: agentCredentials.id })
        .from(agentCredentials)
        .where(
          and(inArray(agentCredentials.userId, serviceIds), isNull(agentCredentials.revokedAt)),
        )
        .pipe(Effect.map((rows) => rows.length)),
    audit: (row) => Effect.asVoid(tx.insert(auditLogs).values(row)),
  };
}
