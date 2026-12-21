import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/effect-sqlite-bun/migrator";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { migrationLineage, migrationPlan } from "./migration-lineage";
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

function lineage(folder: string) {
  return Effect.try({
    try: () => migrationLineage(folder),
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

/** Refuse to serve on a database with missing or unrecognised migrations. */
export const requireSqliteMigrations = Effect.fnUntraced(function* (client: Base) {
  const expected = yield* lineage(sqliteMigrationsFolder);
  const applied = yield* appliedMigrations(client);
  const { pending, unknown } = migrationPlan(expected, applied);
  if (pending.length > 0)
    return yield* Effect.fail(new SqliteError({ reason: "MigrationsPending" }));
  if (unknown > 0) return yield* Effect.fail(new SqliteError({ reason: "MigrationsUnknown" }));
});

export function migrateSqlite(
  path: string,
  migrationsFolder: string,
): Effect.Effect<void, SqliteError> {
  return Effect.scoped(
    Effect.gen(function* () {
      const absolute = yield* parseAbsolutePath(path);
      const local = yield* lineage(migrationsFolder);
      const db = yield* openProvisionedSqlite(absolute);
      // PRAGMA foreign_keys does nothing inside a transaction, so it must be off before the migration
      // starts. A rebuild drops the table it replaces, which would otherwise cascade into referencing rows.
      yield* db.$client`PRAGMA foreign_keys = OFF`.pipe(Effect.mapError(connectionFailure));
      // Drizzle reads the ledger before its own transaction, so this one takes the write lock first.
      yield* db.$client
        .withTransaction(
          Effect.gen(function* () {
            const applied = yield* appliedMigrations(db.$client);
            const plan = migrationPlan(local, applied);
            if (plan.unknown > 0)
              return yield* Effect.fail(new SqliteError({ reason: "MigrationsUnknown" }));
            if (plan.bridging) {
              yield* migrate(db, { migrationsFolder: local.legacyFolder });
              const { name, hash, folderMillis } = plan.bridging;
              yield* db.run(sql`INSERT INTO __drizzle_migrations (name, hash, created_at, applied_at)
                VALUES (${name}, ${hash}, ${folderMillis}, ${new Date().toISOString()})`);
            }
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
      const local = yield* lineage(migrationsFolder);
      const client = yield* openReadonlySqlite(absolute);
      const applied = yield* appliedMigrations(client);
      const { pending, unknown } = migrationPlan(local, applied);
      return { pending: pending.length, unknown };
    }),
  );
}
