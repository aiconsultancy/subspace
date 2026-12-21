import { eq, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Context, Effect } from "effect";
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

/**
 * Lets this transaction reactivate one service identity: the database refuses any other change of
 * a service identity's agent row from inactive to active, and the trigger consumes the mark.
 */
const markServiceReactivationPostgres = (tx: EffectPgDatabase, userId: string) =>
  Effect.asVoid(
    tx.execute(
      sql`select set_config('subspace.service_reactivation', ${userId.toLowerCase()}, true)`,
    ),
  );

/**
 * Lets this transaction reactivate one service identity (`postgres.ts`): a mark the database's
 * trigger consumes when the agent row becomes active, inside the same transaction.
 */
const markServiceReactivationSqlite = (tx: Pick<SqliteTransaction, "run">, userId: string) =>
  Effect.asVoid(
    tx.run(
      sql`insert or replace into service_lifecycle_marks (user_id) values (${userId.toLowerCase()})`,
    ),
  );

// Only this module creates a reading. Outside it one cannot be made without a cast.
const reading = Symbol("service switch reading");
const current = Context.Reference<GuardedSwitch | null>("subspace/ServiceSwitch", {
  defaultValue: () => null,
});

type Transaction = EffectPgDatabase | SqliteTransaction;
class GuardedSwitch {
  constructor(
    private readonly token: typeof reading,
    private readonly tx: Transaction,
    private readonly on: boolean,
    private readonly writeMark: (id: string) => ReturnType<typeof markServiceReactivationPostgres>,
  ) {}

  /** A reading is valid only in the guarded operation which acquired it. */
  require() {
    return Effect.flatMap(current, (active) =>
      active === this && this.token === reading && this.on
        ? Effect.void
        : Effect.fail(serviceIdentitiesDisabled()),
    );
  }

  mark(tx: Transaction, id: string) {
    if (tx !== this.tx) return Effect.fail(serviceIdentitiesDisabled());
    return Effect.andThen(this.require(), () => this.writeMark(id));
  }
}

export type ServiceSwitch = GuardedSwitch;
export const requireServiceSwitch = (value?: ServiceSwitch) =>
  value?.require() ?? Effect.fail(serviceIdentitiesDisabled());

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
) => {
  // A Drizzle transaction exposes rollback. A nested call could already hold an organisation lock.
  if ("rollback" in db) return Effect.die(new Error("Service guard requires a top-level database"));
  return db.transaction((tx) =>
    Effect.flatMap(switchRowPostgres(tx).for("share"), ([row]) => {
      const value = new GuardedSwitch(reading, tx, row?.enabled === true, (id) =>
        markServiceReactivationPostgres(tx, id),
      );
      return Effect.andThen(
        lockOrganisation(tx, organisationId),
        Effect.provideService(work(value, tx), current, value),
      );
    }),
  );
};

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
    Effect.flatMap(switchRowSqlite(tx), ([row]) => {
      const value = new GuardedSwitch(reading, tx, row?.enabled === true, (id) =>
        markServiceReactivationSqlite(tx, id),
      );
      return Effect.provideService(work(value, tx), current, value);
    }),
  );
