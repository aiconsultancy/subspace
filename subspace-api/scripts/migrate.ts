import { Effect } from "effect";
import { reservedUsernames } from "../src/config";
import { Database, databaseLayer } from "../src/db";
import {
  MigrationLocksBusy,
  migrationBlockers,
  migrationLockRetrySeconds,
  migratePostgres,
  postgresMigrationStatus,
} from "../src/db/postgres-migrations";
import { databaseSelection, type DatabaseSelection } from "../src/db/settings";
import {
  migrateSqlite,
  sqliteMigrationsFolder,
  sqliteMigrationStatus,
} from "../src/db/sqlite-migrations";
import { backfillUsernames } from "../src/usernames";

const reserved = reservedUsernames(process.env);
// `--check` changes nothing. It exits with this code when the database lacks migrations, so that an operator
// decides whether to migrate a database the API does not own (the fleet installer's --migrate).
const pendingExitCode = 3;
const busyExitCode = 4; // Also recognised by the fleet installer's external --migrate step.

const migration = (retrySeconds: number) =>
  Effect.gen(function* () {
    const db = yield* Database;
    yield* migratePostgres(db, undefined, retrySeconds);
    // After the schema change has committed, so no lock on the users table is held meanwhile.
    // People need the operator's reserved names, which only the runtime configuration holds, so
    // the backfill runs here rather than in a SQL migration, in short transactions of its own.
    yield* backfillUsernames(db, reserved);
  });

// Drizzle records each applied migration by name in drizzle.__drizzle_migrations and applies the rest.
const check = Effect.gen(function* () {
  const db = yield* Database;
  const status = yield* postgresMigrationStatus(db);
  if (!status) {
    console.log("The database has no migration history.");
    return pendingExitCode;
  }
  const { pending, unknown } = status;
  if (unknown)
    console.log(
      `The database has ${unknown} migration(s) this API does not know: it may be newer than this API.`,
    );
  if (!pending.length) {
    console.log("The database has every migration this API needs.");
    return 0;
  }
  console.log(`The database lacks ${pending.length} migration(s) this API needs.`);
  return pendingExitCode;
});

// The same contract on SQLite. Its status reads the file through a read-only connection, so a missing file is an error.
const checkSqlite = (path: string) =>
  Effect.gen(function* () {
    const { pending, unknown } = yield* sqliteMigrationStatus(path, sqliteMigrationsFolder);
    if (unknown)
      console.log(
        `The database has ${unknown} migration(s) this API does not know: it may be newer than this API.`,
      );
    if (!pending) {
      console.log("The database has every migration this API needs.");
      return 0;
    }
    console.log(`The database lacks ${pending} migration(s) this API needs.`);
    return pendingExitCode;
  });

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const checking = process.argv.includes("--check");
const database: DatabaseSelection = (() => {
  try {
    return databaseSelection(process.env);
  } catch (error) {
    return fail(error instanceof Error ? error.message : "The database selection is not usable.");
  }
})();

const retrySeconds = (() => {
  try {
    return database.backend === "postgres" && !checking
      ? migrationLockRetrySeconds(process.env.SUBSPACE_MIGRATION_LOCK_RETRY_SECONDS)
      : 0;
  } catch (error) {
    return fail(
      error instanceof Error ? error.message : "The PostgreSQL migration retry budget is invalid.",
    );
  }
})();

try {
  if (database.backend === "sqlite") {
    if (checking) process.exitCode = await Effect.runPromise(checkSqlite(database.path));
    else await Effect.runPromise(migrateSqlite(database.path, sqliteMigrationsFolder));
  } else {
    const layer = databaseLayer(database.url);
    if (checking) process.exitCode = await Effect.runPromise(check.pipe(Effect.provide(layer)));
    else await Effect.runPromise(migration(retrySeconds).pipe(Effect.provide(layer)));
  }
} catch (error) {
  console.error(
    error instanceof MigrationLocksBusy
      ? error.message
      : checking
        ? "Could not read the database's migration history. Check the database settings and its permissions."
        : "Database migration failed. Check the database settings, migration files and permissions.",
  );
  process.exitCode = error instanceof MigrationLocksBusy ? busyExitCode : 1;
  if (database.backend === "postgres" && error instanceof MigrationLocksBusy) {
    try {
      // The failed transaction is gone. Start a new pool/connection for a bounded, read-only snapshot.
      const candidates = await Effect.runPromise(
        Effect.flatMap(Database, (db) =>
          Effect.gen(function* () {
            const matching = yield* migrationBlockers(db, error.relation);
            return matching.length || !error.relation
              ? matching
              : yield* migrationBlockers(db, null);
          }),
        ).pipe(Effect.provide(databaseLayer(database.url, 1)), Effect.timeout("3 seconds")),
      );
      if (!candidates.length) console.error("No possible relation-lock blockers remain visible.");
      for (const candidate of candidates)
        console.error(`Possible migration lock blocker: ${JSON.stringify(candidate)}`);
    } catch {
      console.error("Could not inspect current PostgreSQL relation locks.");
    }
  }
}
