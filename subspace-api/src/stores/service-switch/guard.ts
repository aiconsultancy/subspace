import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { eq } from "drizzle-orm";
import { organisations } from "../../db/sqlite-schema";
import type { SqliteDatabase } from "../../db/sqlite";
import { lockOrganisation } from "../../organisation-lock";
import { serviceSwitchStorePostgres } from "./postgres";
import { serviceIdentitiesDisabled } from "./refusal";
import { serviceSwitchStoreSqlite } from "./sqlite";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];
type Transaction = EffectPgDatabase | SqliteTransaction;
type Client = Pick<SqlClient.SqlClient, "transactionService">;
type ClientOwner = { readonly $client?: Client };

const authority = Symbol("service identity write");
export interface ServiceWrite {
  readonly [authority]: true;
}

type Lease = {
  readonly organisationId: string;
  readonly tx: Transaction;
  readonly fibre: number;
  readonly current: Effect.Effect<boolean>;
};
const leases = new WeakMap<ServiceWrite, Lease>();

/** Check when the effect runs. A copied reading, nested savepoint or inherited fibre has no authority. */
export const requireServiceWrite = (
  tx: Transaction,
  organisationId: string,
  value: ServiceWrite | undefined,
) =>
  Effect.gen(function* () {
    const lease = value && leases.get(value);
    if (
      !lease ||
      lease.tx !== tx ||
      lease.organisationId !== organisationId ||
      lease.fibre !== (yield* Effect.fiberId) ||
      !(yield* lease.current)
    )
      return yield* Effect.fail(serviceIdentitiesDisabled());
  });

function topLevel(db: ClientOwner) {
  return Effect.gen(function* () {
    const client = db.$client;
    if (!client || Option.isSome(yield* Effect.serviceOption(client.transactionService)))
      return yield* Effect.fail(serviceIdentitiesDisabled());
    return client;
  });
}

function authorised<A, E>(
  client: Client,
  tx: Transaction,
  organisationId: string,
  work: (value: ServiceWrite) => Effect.Effect<A, E>,
) {
  return Effect.gen(function* () {
    const service = client.transactionService;
    const active = yield* Effect.serviceOption(service);
    if (Option.isNone(active)) return yield* Effect.fail(serviceIdentitiesDisabled());
    const current = Effect.map(
      Effect.serviceOption(service),
      (found) => Option.isSome(found) && found.value === active.value,
    );
    const value: ServiceWrite = { [authority]: true };
    const fibre = yield* Effect.fiberId;
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        leases.set(value, { tx, organisationId, fibre, current });
        return value;
      }),
      work,
      () =>
        Effect.sync(() => {
          leases.delete(value);
        }),
    );
  });
}

/** Lock the switch before the organisation. The caller cannot select a transaction based on an unlocked read. */
export function guardedServiceWrite<A, E>(
  db: EffectPgDatabase & ClientOwner,
  organisationId: string,
  work: (tx: EffectPgDatabase, value: ServiceWrite) => Effect.Effect<A, E>,
) {
  return Effect.gen(function* () {
    const client = yield* topLevel(db);
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        if ((yield* serviceSwitchStorePostgres(tx).lockSwitch()) !== true)
          return yield* Effect.fail(serviceIdentitiesDisabled());
        if (!(yield* lockOrganisation(tx, organisationId)).length)
          return yield* Effect.fail(serviceIdentitiesDisabled());
        return yield* authorised(client, tx, organisationId, (value) => work(tx, value));
      }),
    );
  });
}

/** SQLite holds its single writer lock throughout the callback. */
export function guardedServiceWriteSqlite<A, E>(
  db: SqliteDatabase,
  organisationId: string,
  work: (tx: SqliteTransaction, value: ServiceWrite) => Effect.Effect<A, E>,
) {
  return Effect.gen(function* () {
    const client = yield* topLevel(db);
    return yield* db
      .transaction((tx) =>
        Effect.gen(function* () {
          if ((yield* serviceSwitchStoreSqlite(tx).lockSwitch()) !== true)
            return yield* Effect.fail(serviceIdentitiesDisabled());
          const [org] = yield* tx
            .select({ id: organisations.id })
            .from(organisations)
            .where(eq(organisations.id, organisationId));
          if (!org) return yield* Effect.fail(serviceIdentitiesDisabled());
          return yield* authorised(client, tx, organisationId, (value) => work(tx, value));
        }),
      )
      .pipe(Effect.provideService(SqlClient.BeginTransaction, "BEGIN IMMEDIATE"));
  });
}
