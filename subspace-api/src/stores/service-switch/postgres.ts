import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import {
  agentCredentials,
  auditLogs,
  organisations,
  serviceAgents,
  serviceIdentitySwitch,
  users,
} from "../../schema";
import { lockOrganisation, lockOrganisations } from "../../organisation-lock";
import type { ServiceSwitchStore } from "./policy";

/**
 * Whether service identities are enabled, read FOR SHARE: a concurrent `disable`, which locks the
 * switch row FOR UPDATE first, waits for this transaction, and this one waits for a `disable` in
 * progress. A missing row reads as off.
 */
const serviceSwitchOnPostgres = (tx: EffectPgDatabase) =>
  tx
    .select({ enabled: serviceIdentitySwitch.enabled })
    .from(serviceIdentitySwitch)
    .where(eq(serviceIdentitySwitch.id, 1))
    .for("share")
    .pipe(Effect.map(([row]) => row?.enabled === true));

/**
 * The one lock order for an operation that can activate a service identity or add a service key
 * (enrolment, reactivation, a key's registration): the switch FOR SHARE, then the organisation, then
 * the work, which gets the switch as it read it. `disable` (`policy.ts`) takes the switch FOR UPDATE,
 * then every organisation, then users and keys, so neither waits on the other in a cycle. Nothing
 * else takes the switch, so no path that already holds an organisation can reverse the order.
 */
export const serviceGuardedTransaction = <A, E>(
  db: EffectPgDatabase,
  organisationId: string,
  work: (switchOn: boolean, tx: EffectPgDatabase) => Effect.Effect<A, E>,
) =>
  db.transaction((tx) =>
    Effect.flatMap(serviceSwitchOnPostgres(tx), (switchOn) =>
      Effect.andThen(lockOrganisation(tx, organisationId), work(switchOn, tx)),
    ),
  );

/**
 * Lets this transaction reactivate one service identity: the database refuses any other change of
 * a service identity's agent row from inactive to active, and the trigger consumes the mark.
 */
export const markServiceReactivationPostgres = (tx: EffectPgDatabase, userId: string) =>
  Effect.asVoid(
    tx.execute(
      sql`select set_config('subspace.service_reactivation', ${userId.toLowerCase()}, true)`,
    ),
  );

/** The PostgreSQL switch command (`policy.ts`), in the transaction the caller opened. */
export function serviceSwitchStorePostgres(tx: EffectPgDatabase): ServiceSwitchStore {
  const serviceIds = tx.select({ id: serviceAgents.userId }).from(serviceAgents);
  return {
    available: () =>
      tx
        .execute<{ name: string | null }>(
          sql`select to_regclass('service_identity_switch')::text as name`,
        )
        .pipe(Effect.map(({ rows }) => Boolean(rows[0]?.name))),
    enabled: () =>
      tx
        .select({ enabled: serviceIdentitySwitch.enabled })
        .from(serviceIdentitySwitch)
        .where(eq(serviceIdentitySwitch.id, 1))
        .pipe(Effect.map(([row]) => row?.enabled)),
    lockSwitch: () =>
      tx
        .select({ enabled: serviceIdentitySwitch.enabled })
        .from(serviceIdentitySwitch)
        .where(eq(serviceIdentitySwitch.id, 1))
        .for("update")
        .pipe(Effect.map(([row]) => row?.enabled)),
    lockOrganisations: () => Effect.asVoid(lockOrganisations(tx)),
    turnOff: (at) =>
      tx
        .update(serviceIdentitySwitch)
        .set({ enabled: false, changedAt: at })
        .where(eq(serviceIdentitySwitch.id, 1))
        .returning({ id: serviceIdentitySwitch.id })
        .pipe(Effect.map((rows) => rows.length)),
    restoreOff: (at) =>
      Effect.asVoid(
        tx.insert(serviceIdentitySwitch).values({ id: 1, enabled: false, changedAt: at }),
      ),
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
