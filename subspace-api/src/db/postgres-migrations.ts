import { sql } from "drizzle-orm";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { migrate } from "drizzle-orm/effect-postgres/migrator";
import { Cause, Effect, Result } from "effect";
import { isSqlError } from "effect/sql/SqlError";
import { fileURLToPath } from "node:url";
import type { Database } from "../db";
import { migrationLineage, migrationPlan, type MigrationStatus } from "./migration-lineage";

export const postgresMigrationsFolder = fileURLToPath(new URL("../../drizzle", import.meta.url));
export const DEFAULT_MIGRATION_LOCK_RETRY_SECONDS = 300;
type Db = (typeof Database)["Service"];

function appliedNames(db: Db) {
  return Effect.gen(function* () {
    const [journal] = yield* db.execute<{ name: string | null }>(
      sql`SELECT to_regclass('drizzle.__drizzle_migrations')::text AS name`,
      "objects",
    );
    if (!journal?.name) return undefined;
    const rows = yield* db.execute<{ name: string | null }>(
      sql`SELECT name FROM drizzle.__drizzle_migrations`,
      "objects",
    );
    return rows.flatMap(({ name }) => (name ? [name] : []));
  });
}

export function postgresMigrationStatus(db: Db) {
  return Effect.map(appliedNames(db), (applied): MigrationStatus | undefined => {
    if (!applied) return undefined;
    const { pending, unknown } = migrationPlan(migrationLineage(postgresMigrationsFolder), applied);
    return { pending, unknown };
  });
}

/** Time budget starts at the first lock refusal, not when uncontended DDL starts. */
export function migrationLockRetrySeconds(setting: string | undefined) {
  if (setting === undefined) return DEFAULT_MIGRATION_LOCK_RETRY_SECONDS;
  if (!/^[1-9][0-9]{0,3}$/u.test(setting) || Number(setting) > 1800)
    throw new MigrationConfigurationError(
      "SUBSPACE_MIGRATION_LOCK_RETRY_SECONDS must be an integer from 1 to 1800.",
    );
  return Number(setting);
}

export class MigrationConfigurationError extends Error {}

type MigrationLockHolder = {
  backend_type: string | null;
  pid: number;
  state: string | null;
  relations: string[];
};

export class MigrationLocksBusy extends Error {
  constructor(readonly holders: readonly MigrationLockHolder[] | undefined) {
    super(
      "Could not acquire PostgreSQL migration locks before the retry budget expired. Let active writers, readers, backups or vacuum finish, then retry the upgrade.",
    );
    this.name = "MigrationLocksBusy";
  }
}

/** Retry only a PostgreSQL lock timeout, never a defect or a different failure in a combined cause. */
export function isMigrationLockTimeout(error: unknown): error is EffectDrizzleQueryError {
  return (
    error instanceof EffectDrizzleQueryError &&
    Cause.isCause(error.cause) &&
    error.cause.reasons.length > 0 &&
    error.cause.reasons.every((reason) => {
      if (!Cause.isFailReason(reason) || !isSqlError(reason.error)) return false;
      const { cause } = reason.error.reason;
      return (
        typeof cause === "object" && cause !== null && "code" in cause && cause.code === "55P03"
      );
    })
  );
}

/** After rollback, sample current candidates, not an exact historical wait graph. */
function sampleLockHolders(db: Db) {
  return db.execute<MigrationLockHolder>(
    sql`
    SELECT a.backend_type, l.pid, a.state, array_agg(DISTINCT c.relname::text ORDER BY c.relname::text) AS relations
    FROM pg_catalog.pg_locks l
    JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid AND a.datname = current_database()
    JOIN pg_catalog.pg_class c ON c.oid = l.relation
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE l.granted AND l.locktype = 'relation' AND l.pid <> pg_backend_pid()
        AND l.database = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
      AND n.nspname = ANY(current_schemas(false)) AND c.relkind IN ('r', 'p', 'f', 'm')
    GROUP BY a.backend_type, l.pid, a.state
      ORDER BY l.pid
  `,
    "objects",
  );
}

type MigrationClient = {
  readonly pid: number;
  readonly client_addr: string | null;
  readonly backend_start: string | null;
};

export class MigrationClientsPresent extends Error {
  constructor(readonly clients: readonly MigrationClient[]) {
    super(
      "PostgreSQL still has other client sessions. No schema migration was run. Stop all API instances, disconnect clients and rerun the migration.",
    );
    this.name = "MigrationClientsPresent";
  }
}

// Non-members can see usesysid, but not backend_type. Treat a hidden role-owned
// session as a client: it could also be an extension worker. Hidden role-less
// processes (such as autovacuum) are not client sessions.
export const migrationClientPredicate = sql`(
  backend_type = 'client backend' OR (backend_type IS NULL AND usesysid IS NOT NULL)
)`;

function requireIdleDatabase(db: Db) {
  return db
    .execute<MigrationClient>(
      sql`
    SELECT pid, host(client_addr) AS client_addr,
           to_char(backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS backend_start
    FROM pg_catalog.pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid()
      AND ${migrationClientPredicate}
      ORDER BY pid
  `,
      "objects",
    )
    .pipe(
      Effect.flatMap((clients) =>
        clients.length ? Effect.fail(new MigrationClientsPresent(clients)) : Effect.void,
      ),
    );
}

function letAutovacuumYield(db: Db, deadline: number) {
  return Effect.gen(function* () {
    // On an otherwise idle database, let PostgreSQL's deadlock timer fire
    // before lock_timeout so it can cancel a blocking, interruptible autovacuum.
    // Do not widen the wait just because an ordinary writer or reader holds a lock.
    const [setting] = yield* db.execute<{ deadlock_ms: number }>(
      sql`
        SELECT setting::int AS deadlock_ms
        FROM pg_catalog.pg_settings WHERE name = 'deadlock_timeout'
          AND EXISTS (
            SELECT 1 FROM pg_catalog.pg_stat_activity
            WHERE datname = current_database() AND backend_type = 'autovacuum worker'
          )
          AND NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid()
              AND ${migrationClientPredicate}
          )
      `,
      "objects",
    );
    if (!setting) return;
    const wait = setting.deadlock_ms + 100; // Leave time for the worker to release its locks after the signal.
    if (wait >= deadline - performance.now()) return;
    yield* db.execute(sql`SELECT pg_catalog.set_config('lock_timeout', ${`${wait}ms`}, true)`);
  });
}

export function migratePostgres(
  db: Db,
  {
    folder = postgresMigrationsFolder,
    retrySeconds = DEFAULT_MIGRATION_LOCK_RETRY_SECONDS,
    requireIdle = false,
  }: { folder?: string; retrySeconds?: number; requireIdle?: boolean } = {},
) {
  return Effect.gen(function* () {
    const lineage = migrationLineage(folder);
    const migrateOnce = (ddlRetryDeadline: number | undefined) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          // Check before looking for the advisory lock, on every attempt. This
          // is not a fence against reconnects; all API instances must stay stopped.
          if (requireIdle) yield* requireIdleDatabase(tx);
          // Serialise the legacy upgrade and its baseline receipt with API startup on any replica.
          const [lock] = yield* tx.execute<{ acquired: boolean }>(
            sql`SELECT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtext('subspace-api-migrations')) AS acquired`,
            "objects",
          );
          if (!lock?.acquired) return false;
          // DDL cannot generally request NOWAIT. Use PostgreSQL's minimum positive lock wait for
          // all remaining statements, independent of any writer's deadlock timer. This is not a
          // statement deadline: a migration can still run for as long as it needs once a lock is granted.
          yield* tx.execute(sql`SET LOCAL lock_timeout = '1ms'`);
          if (ddlRetryDeadline !== undefined) yield* letAutovacuumYield(tx, ddlRetryDeadline);
          const applied = (yield* appliedNames(tx)) ?? [];
          const plan = migrationPlan(lineage, applied);
          if (lineage.baseline && plan.pending.length > 0 && plan.unknown > 0)
            return yield* Effect.fail(new Error("The database has unknown migrations."));

          if (plan.bridging) {
            yield* migrate(tx, { migrationsFolder: lineage.legacyFolder });
            const { name, hash, folderMillis } = plan.bridging;
            yield* tx.execute(sql`INSERT INTO drizzle.__drizzle_migrations (name, hash, created_at)
        VALUES (${name}, ${hash}, ${folderMillis})`);
          }
          yield* migrate(tx, { migrationsFolder: folder });
          return true;
        }),
      );
    let deadline: number | undefined;
    let ddlContended = false;
    let backoff = 100;
    while (deadline === undefined || performance.now() < deadline) {
      const result = yield* Effect.result(migrateOnce(ddlContended ? deadline : undefined));
      // The outer transaction has rolled back all DDL, journal writes and partial locks.
      if (Result.isSuccess(result)) {
        if (result.success) return;
        ddlContended = false;
      } else {
        if (!isMigrationLockTimeout(result.failure)) return yield* Effect.fail(result.failure);
        ddlContended = true;
      }
      const now = performance.now();
      deadline ??= now + retrySeconds * 1000;
      const remaining = deadline - now;
      if (remaining <= 1) break;
      const delay = backoff * (0.5 + Math.random() * 0.5);
      // Leave room for a final non-blocking attempt, but never start it after the deadline.
      yield* Effect.sleep(Math.min(delay, remaining - 1));
      backoff = Math.min(backoff * 2, 4000);
    }
    const sampled = yield* Effect.result(sampleLockHolders(db).pipe(Effect.timeout("3 seconds")));
    return yield* Effect.fail(
      new MigrationLocksBusy(Result.isSuccess(sampled) ? sampled.success : undefined),
    );
  });
}
