import { PgClient } from "@effect/sql-pg";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { Context, Effect, Layer, Redacted } from "effect";
import { SelectedDatabase } from "./db/selected";

export class Database extends Context.Service<Database, PgDrizzle.EffectPgDatabase>()(
  "subspace/Database",
) {}

export function databaseLayer(
  url: string,
  maxConnections = 10,
  applicationName?: string,
  startupParameters?: Readonly<Record<string, string>>,
) {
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
        startupParameters,
      }),
    ),
  );
}
