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

/** The SQLite switch command (`policy.ts`), in the caller's BEGIN IMMEDIATE transaction. */
export function serviceSwitchStoreSqlite(tx: SqliteTransaction): ServiceSwitchStore {
  const serviceIds = tx.select({ id: serviceAgents.userId }).from(serviceAgents);
  const enabled = () =>
    tx
      .select({ enabled: serviceIdentitySwitch.enabled })
      .from(serviceIdentitySwitch)
      .where(eq(serviceIdentitySwitch.id, 1))
      .pipe(Effect.map(([row]) => row?.enabled));
  return {
    available: () =>
      tx
        .select({ name: sql<string>`name` })
        .from(sql`sqlite_master`)
        .where(sql`type = 'table' and name = 'service_identity_switch'`)
        .pipe(Effect.map((rows) => rows.length > 0)),
    enabled,
    // BEGIN IMMEDIATE already holds the database's one write lock.
    lockSwitch: enabled,
    // Keep disable usable before the receipt migration. A schema-derived insert names every column.
    repairRow: (at) =>
      tx
        .all(sql`insert into service_identity_switch (id, enabled, changed_at)
        values (1, false, ${at.getTime()}) on conflict do nothing returning id;`)
        .pipe(Effect.map((rows) => rows.length > 0)),
    receipt: () =>
      tx
        .select({ receipt: serviceIdentitySwitch.retirementReceipt })
        .from(serviceIdentitySwitch)
        .where(eq(serviceIdentitySwitch.id, 1))
        .pipe(Effect.map(([row]) => row?.receipt)),
    recordRetirement: (id) =>
      Effect.asVoid(
        tx
          .update(serviceIdentitySwitch)
          .set({ retirementReceipt: id })
          .where(eq(serviceIdentitySwitch.id, 1)),
      ),
    turnOff: (at) =>
      Effect.asVoid(
        tx
          .update(serviceIdentitySwitch)
          .set({ enabled: false, changedAt: at })
          .where(eq(serviceIdentitySwitch.id, 1)),
      ),
    lockOrganisations: () => Effect.void,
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
