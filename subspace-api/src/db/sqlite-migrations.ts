import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/effect-sqlite-bun/migrator";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { Effect } from "effect";
import type { Base } from "effect/sql/SqlClient";
import { SqlError } from "effect/sql/SqlError";
import {
  connectionFailure,
  openProvisionedSqlite,
  openReadonlySqlite,
  parseAbsolutePath,
  SqliteError,
} from "./sqlite";

export const sqliteMigrationsFolder = fileURLToPath(
  new URL("../../drizzle-sqlite", import.meta.url),
);

export interface SqliteMigrationStatus {
  readonly pending: number;
  readonly unknown: number;
}

function migrationNames(migrationsFolder: string) {
  return Effect.try({
    try: () => {
      const names = readMigrationFiles({ migrationsFolder }).map((migration) => migration.name);
      if (names.length === 0) throw new Error("No SQLite migrations found.");
      return names;
    },
    catch: () => new SqliteError({ reason: "MigrationsUnreadable" }),
  });
}

function migrationFailure(cause: unknown) {
  if (cause instanceof SqliteError) return cause;
  return new SqliteError({
    reason:
      cause instanceof SqlError && cause.reason._tag === "LockTimeoutError"
        ? "Locked"
        : "MigrationFailed",
  });
}

function appliedMigrations(client: Base) {
  return Effect.gen(function* () {
    const tables =
      yield* client`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'`;
    if (tables.length === 0) return [];
    const rows = yield* client<{
      readonly name: string | null;
    }>`SELECT name FROM __drizzle_migrations`;
    return rows.flatMap((row) => (row.name === null ? [] : [row.name]));
  }).pipe(Effect.mapError(connectionFailure));
}

function migrationStatus(
  local: readonly string[],
  applied: readonly string[],
): SqliteMigrationStatus {
  const known = new Set(local);
  const done = new Set(applied);
  return {
    pending: local.filter((name) => !done.has(name)).length,
    unknown: applied.filter((name) => !known.has(name)).length,
  };
}

/** Refuse to serve on a database with missing or unrecognised migrations. */
export const requireSqliteMigrations = Effect.fnUntraced(function* (client: Base) {
  const expected = yield* migrationNames(sqliteMigrationsFolder);
  const applied = yield* appliedMigrations(client);
  const { pending, unknown } = migrationStatus(expected, applied);
  if (pending > 0) return yield* Effect.fail(new SqliteError({ reason: "MigrationsPending" }));
  if (unknown > 0) return yield* Effect.fail(new SqliteError({ reason: "MigrationsUnknown" }));
});

export function migrateSqlite(
  path: string,
  migrationsFolder: string,
): Effect.Effect<void, SqliteError> {
  return Effect.scoped(
    Effect.gen(function* () {
      const absolute = yield* parseAbsolutePath(path);
      const local = yield* migrationNames(migrationsFolder);
      const db = yield* openProvisionedSqlite(absolute);
      // PRAGMA foreign_keys does nothing inside a transaction, so it must be off before the migration
      // starts. A rebuild drops the table it replaces, which would otherwise cascade into referencing rows.
      yield* db.$client`PRAGMA foreign_keys = OFF`.pipe(Effect.mapError(connectionFailure));
      // Drizzle reads the ledger before its own transaction, so this one takes the write lock first.
      yield* db.$client
        .withTransaction(
          Effect.gen(function* () {
            const applied = yield* appliedMigrations(db.$client);
            if (migrationStatus(local, applied).unknown > 0)
              return yield* Effect.fail(new SqliteError({ reason: "MigrationsUnknown" }));
            yield* Effect.try({
              try: () => migrate(db, { migrationsFolder }),
              catch: () => new SqliteError({ reason: "MigrationsUnreadable" }),
            }).pipe(Effect.flatten);
            // With enforcement off, a dangling reference is only visible here, before the commit.
            const violations = yield* db.$client`PRAGMA foreign_key_check`;
            if (violations.length > 0)
              return yield* Effect.fail(new SqliteError({ reason: "MigrationFailed" }));
          }),
        )
        .pipe(Effect.mapError(migrationFailure));
    }),
  );
}

export function sqliteMigrationStatus(
  path: string,
  migrationsFolder: string,
): Effect.Effect<SqliteMigrationStatus, SqliteError> {
  return Effect.scoped(
    Effect.gen(function* () {
      const absolute = yield* parseAbsolutePath(path);
      const local = yield* migrationNames(migrationsFolder);
      const client = yield* openReadonlySqlite(absolute);
      const applied = yield* appliedMigrations(client);
      return migrationStatus(local, applied);
    }),
  );
}
