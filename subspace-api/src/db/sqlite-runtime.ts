import { Context, Effect, Layer } from "effect";
import { IssueChangeSource } from "../updates";
import { sqliteIssueChanges } from "../updates/sqlite";
import { SelectedDatabase } from "./selected";
import { openSqlite } from "./sqlite";
import { requireSqliteMigrations } from "./sqlite-migrations";

/** One connection and one publisher, both scoped to the server's shared resources. */
export function sqliteRuntimeLayer(path: string) {
  return Layer.effectContext(
    Effect.gen(function* () {
      const db = yield* openSqlite(path);
      yield* requireSqliteMigrations(db.$client);
      const { source, publish } = yield* sqliteIssueChanges();
      return Context.make(SelectedDatabase, { backend: "sqlite", db, publish }).pipe(
        Context.add(IssueChangeSource, source),
      );
    }),
  );
}
