import { Context, Effect } from "effect";
import type { Database } from "../db";
import type { IssueActivityPublisher } from "../stores/issue-activity/sqlite";
import type { SqliteDatabase } from "./sqlite";

type PostgresDatabase = (typeof Database)["Service"];

export type SelectedDatabaseValue =
  | { readonly backend: "postgres"; readonly db: PostgresDatabase }
  | {
      readonly backend: "sqlite";
      readonly db: SqliteDatabase;
      readonly publish: IssueActivityPublisher;
    };

export class SelectedDatabase extends Context.Service<SelectedDatabase, SelectedDatabaseValue>()(
  "subspace/SelectedDatabase",
) {}

/** Both implementations are required. A failed operation never changes the selected backend. */
export function onBackend<A, E, R, B, F, S>(options: {
  readonly postgres: (db: PostgresDatabase) => Effect.Effect<A, E, R>;
  readonly sqlite: (db: SqliteDatabase, publish: IssueActivityPublisher) => Effect.Effect<B, F, S>;
}): Effect.Effect<A | B, E | F, R | S | SelectedDatabase> {
  return Effect.flatMap(SelectedDatabase, (selected): Effect.Effect<A | B, E | F, R | S> =>
    selected.backend === "postgres"
      ? options.postgres(selected.db)
      : options.sqlite(selected.db, selected.publish),
  );
}
