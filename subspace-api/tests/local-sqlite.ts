import { Effect, type Scope } from "effect";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import { migrateSqlite } from "../src/db/sqlite-migrations";

const migrationsFolder = fileURLToPath(new URL("../drizzle-sqlite", import.meta.url));

/** A fresh SQLite file with the API's migrations applied. */
export async function isolatedSqliteDatabase() {
  const directory = await mkdtemp(join(tmpdir(), "subspace-sqlite-"));
  const path = join(directory, "subspace.db");
  const drop = () => rm(directory, { recursive: true, force: true });
  try {
    await Effect.runPromise(migrateSqlite(path, migrationsFolder));
    return { path, drop };
  } catch (error) {
    await drop();
    throw error;
  }
}

export async function withSqlite<A, E>(
  use: (db: SqliteDatabase, path: string) => Effect.Effect<A, E, Scope.Scope>,
): Promise<A> {
  const fixture = await isolatedSqliteDatabase();
  try {
    return await Effect.runPromise(
      Effect.scoped(Effect.flatMap(openSqlite(fixture.path), (db) => use(db, fixture.path))),
    );
  } finally {
    await fixture.drop();
  }
}
