import { Effect, type Layer } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import { databaseLayer } from "../db";
import { type SelectedDatabase } from "./selected";
import { type DatabaseSelection } from "./settings";
import type { SqliteError } from "./sqlite";
import { sqliteRuntimeLayer } from "./sqlite-runtime";

/**
 * Runs a host command's work on the backend its selection names, and closes that database when the
 * work ends. PostgreSQL keeps the command's own pool size; the SQLite file opens only when selected.
 */
export function runCommand<A, E>(
  work: Effect.Effect<A, E, SelectedDatabase>,
  selection: DatabaseSelection,
  postgresPoolSize = 10,
): Promise<A> {
  const layer: Layer.Layer<SelectedDatabase, SqlError | SqliteError> =
    selection.backend === "postgres"
      ? databaseLayer(selection.url, postgresPoolSize)
      : sqliteRuntimeLayer(selection.path);
  return Effect.runPromise(work.pipe(Effect.provide(layer)));
}
