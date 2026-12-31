import { PgClient } from "@effect/sql-pg";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { Context, Effect, Layer, Redacted } from "effect";
import { SelectedDatabase } from "./db/selected";

export class Database extends Context.Service<Database, PgDrizzle.EffectPgDatabase>()(
  "subspace/Database",
) {}

// Bound each statement and fail sooner on contention. Idle transactions can
// hold locks too, but an idle LISTEN session is outside a transaction.
const runtimeTimeouts = {
  statement_timeout: "30s",
  lock_timeout: "5s",
  idle_in_transaction_session_timeout: "60s",
};

export function databaseLayer(url: string, maxConnections = 10, applicationName?: string) {
  return Layer.effectContext(
    Effect.map(PgDrizzle.makeWithDefaults(), (db) =>
      Context.make(Database, db).pipe(Context.add(SelectedDatabase, { backend: "postgres", db })),
    ),
  ).pipe(
    Layer.provideMerge(
      PgClient.layer({
        url: Redacted.make(url),
        maxConnections,
        applicationName,
        startupParameters: runtimeTimeouts,
      }),
    ),
  );
}
