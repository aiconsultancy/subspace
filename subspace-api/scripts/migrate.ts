import { PgClient } from "@effect/sql-pg";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { Effect, Exit, Redacted, Scope } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import { reservedUsernames } from "../src/config";
import { Database, databaseLayer } from "../src/db";
import type { MigrationStatus } from "../src/db/migration-lineage";
import {
  initialMigrationAdmissionDeadline,
  MigrationClientsPresent,
  MigrationConfigurationError,
  MigrationLocksBusy,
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
const configurationExitCode = 5;
const clientsPresentExitCode = 6;

const migration = (url: string, retrySeconds: number, requireIdle: boolean) =>
  Effect.scoped(
    Effect.gen(function* () {
      // Own the physical connection so an admission timeout can close it. A
      // wedged BEGIN or idle query must not outlive the deadline on a pooled lease.
      const scope = yield* Scope.fork(yield* Effect.scope);
      const close = Scope.close(scope, Exit.void);
      const firstDeadline = initialMigrationAdmissionDeadline(retrySeconds);
      const client = yield* PgClient.makeClient({ url: Redacted.make(url) }).pipe(
        Effect.provide(Reactivity.layer),
        Scope.provide(scope),
        Effect.timeoutOrElse({
          duration: Math.max(0, firstDeadline - performance.now()),
          orElse: () => Effect.andThen(close, Effect.fail(new MigrationLocksBusy(undefined))),
        }),
      );
      const db = yield* PgDrizzle.makeWithDefaults().pipe(
        Effect.provideService(PgClient.PgClient, client),
      );
      yield* migratePostgres(db, {
        retrySeconds,
        requireIdle,
        admission: { firstDeadline, close },
      });
      // After the schema change has committed, so no lock on the users table is held meanwhile.
      // People need the operator's reserved names, which only the runtime configuration holds, so
      // the backfill runs here rather than in a SQL migration, in short transactions of its own.
      yield* backfillUsernames(db, reserved);
    }),
  );

function showStatus(status: MigrationStatus | undefined) {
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
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const checking = process.argv.includes("--check");
const requireIdle = process.argv.includes("--require-idle");
const database: DatabaseSelection = (() => {
  try {
    return databaseSelection(process.env);
  } catch (error) {
    return fail(error instanceof Error ? error.message : "The database selection is not usable.");
  }
})();

try {
  if (requireIdle && (checking || database.backend !== "postgres"))
    throw new MigrationConfigurationError("--require-idle applies only to PostgreSQL migrations.");
  if (database.backend === "sqlite") {
    if (checking)
      process.exitCode = await Effect.runPromise(
        sqliteMigrationStatus(database.path, sqliteMigrationsFolder).pipe(Effect.map(showStatus)),
      );
    else await Effect.runPromise(migrateSqlite(database.path, sqliteMigrationsFolder));
  } else {
    // The idle check excludes its own backend. The migration command should never
    // create another client session on the target database itself.
    const layer = databaseLayer(database.url, 1);
    if (checking)
      process.exitCode = await Effect.runPromise(
        Effect.flatMap(Database, postgresMigrationStatus).pipe(
          Effect.map(showStatus),
          Effect.provide(layer),
        ),
      );
    else {
      const retrySeconds = migrationLockRetrySeconds(
        process.env.SUBSPACE_MIGRATION_LOCK_RETRY_SECONDS,
      );
      await Effect.runPromise(migration(database.url, retrySeconds, requireIdle));
    }
  }
} catch (error) {
  const code =
    error instanceof MigrationLocksBusy
      ? busyExitCode
      : error instanceof MigrationConfigurationError
        ? configurationExitCode
        : error instanceof MigrationClientsPresent
          ? clientsPresentExitCode
          : 1;
  console.error(
    code !== 1 && error instanceof Error
      ? error.message
      : checking
        ? "Could not read the database's migration history. Check the database settings and its permissions."
        : "Database migration failed. Check the database settings, migration files and permissions.",
  );
  if (error instanceof MigrationClientsPresent) {
    for (const client of error.clients)
      console.error(`PostgreSQL client session: ${JSON.stringify(client)}`);
  } else if (error instanceof MigrationLocksBusy) {
    if (error.holders === undefined)
      console.error("Could not inspect current PostgreSQL relation locks.");
    else if (!error.holders.length)
      console.error("No possible relation-lock blockers remain visible.");
    for (const holder of error.holders ?? [])
      console.error(`Possible migration lock blocker: ${JSON.stringify(holder)}`);
  }
  process.exitCode = code;
}
