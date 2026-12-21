import { Effect } from "effect";
import { Database, databaseLayer } from "./db";
import { openSqlite } from "./db/sqlite";
import { databaseSelection } from "./db/settings";
import type { ServiceSwitchStore } from "./stores/service-switch/policy";
import { serviceSwitchStorePostgres } from "./stores/service-switch/postgres";
import { serviceSwitchStoreSqlite } from "./stores/service-switch/sqlite";

/**
 * Runs work against the service identity switch of the database env selects, as `db:migrate`
 * selects it, in one transaction (scripts/service-identities.ts).
 */
export const runServiceSwitch = <A>(
  env: Record<string, string | undefined>,
  work: (store: ServiceSwitchStore) => Effect.Effect<A, unknown>,
) => {
  const database = databaseSelection(env);
  if (database.backend === "sqlite")
    return Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(openSqlite(database.path), (db) =>
          db.transaction((tx) => work(serviceSwitchStoreSqlite(tx))),
        ),
      ),
    );
  return Effect.runPromise(
    Effect.flatMap(Database, (db) =>
      db.transaction((tx) => work(serviceSwitchStorePostgres(tx))),
    ).pipe(Effect.provide(databaseLayer(database.url, 1))),
  );
};
