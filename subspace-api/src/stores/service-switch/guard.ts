import { eq } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { lockOrganisation } from "../../organisation-lock";
import { problem } from "../../problems";
import { serviceIdentitySwitch } from "../../schema";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

/** The switch row's one query on PostgreSQL; a caller adds the lock it needs. */
export const switchRowPostgres = (tx: EffectPgDatabase) =>
  tx
    .select({ enabled: serviceIdentitySwitch.enabled })
    .from(serviceIdentitySwitch)
    .where(eq(serviceIdentitySwitch.id, 1));

/** The switch row's one query on SQLite, whose `BEGIN IMMEDIATE` is the lock. */
export const switchRowSqlite = (tx: Pick<SqliteDatabase, "select">) =>
  tx
    .select({ enabled: sqlite.serviceIdentitySwitch.enabled })
    .from(sqlite.serviceIdentitySwitch)
    .where(eq(sqlite.serviceIdentitySwitch.id, 1));

// Not exported: the constructor needs it, so no other module can make a reading.
const reading: unique symbol = Symbol("service switch reading");

/**
 * The service identity switch as a guarded transaction read it. Only this module makes one, in
 * `serviceGuardedTransaction` and its SQLite form, so an operation that activates a service identity
 * or registers a service key can only run where the switch was read before the organisation's lock:
 * no caller can assert the switch without reading it. A missing row reads as off.
 */
export class ServiceSwitch {
  // A private member makes the type nominal: no object literal stands in for a reading.
  private readonly token: typeof reading;

  constructor(
    token: typeof reading,
    readonly on: boolean,
  ) {
    this.token = token;
  }

  /** Fails with 409 unless the switch was read on. */
  require() {
    return this.on ? Effect.void : Effect.fail(serviceIdentitiesDisabled());
  }
}

export const serviceIdentitiesDisabled = () =>
  problem(409, "Service identities are disabled for this installation.");

/**
 * The one lock order for an operation that can activate a service identity or add a service key
 * (enrolment, a service identity's reactivation, a service key's registration): the switch FOR SHARE,
 * then the organisation, then the work, which gets the switch as it read it. `disable` (`policy.ts`)
 * takes the switch FOR UPDATE, then every organisation, then users and keys, so neither waits on the
 * other in a cycle. Nothing else takes the switch, so no path that already holds an organisation can
 * reverse the order.
 */
export const serviceGuardedTransaction = <A, E>(
  db: EffectPgDatabase,
  organisationId: string,
  work: (serviceSwitch: ServiceSwitch, tx: EffectPgDatabase) => Effect.Effect<A, E>,
) =>
  db.transaction((tx) =>
    Effect.flatMap(
      switchRowPostgres(tx)
        .for("share")
        .pipe(Effect.map(([row]) => new ServiceSwitch(reading, row?.enabled === true))),
      (serviceSwitch) =>
        Effect.andThen(lockOrganisation(tx, organisationId), work(serviceSwitch, tx)),
    ),
  );

/**
 * SQLite's form of `serviceGuardedTransaction`: the write transaction is `BEGIN IMMEDIATE`, which
 * already holds the database's one write lock, so the work gets the switch as it stands for the whole
 * transaction.
 */
export const serviceGuardedTransactionSqlite = <A, E>(
  db: Pick<SqliteDatabase, "transaction">,
  work: (serviceSwitch: ServiceSwitch, tx: SqliteTransaction) => Effect.Effect<A, E>,
) =>
  db.transaction((tx) =>
    Effect.flatMap(switchRowSqlite(tx), ([row]) =>
      work(new ServiceSwitch(reading, row?.enabled === true), tx),
    ),
  );
