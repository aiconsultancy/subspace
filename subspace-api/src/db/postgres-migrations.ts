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

export class MigrationLocksBusy extends Error {
  constructor(readonly holders: readonly MigrationClient[] | undefined) {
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

type MigrationClient = {
  readonly pid: number;
  readonly client_addr: string | null;
  readonly backend_start: string | null;
};

const activityIdentifiers = sql`a.pid, host(a.client_addr) AS client_addr,
  to_char(a.backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS backend_start`;

/** Within a transaction, do not resolve catalog helpers or operators through user schemas. */
function catalogActivity<A, E>(db: Db, work: (schemas: string[]) => Effect.Effect<A, E>) {
  return Effect.gen(function* () {
    const [original] = yield* db.execute<{ path: string; schemas: string[] }>(
      sql`SELECT pg_catalog.current_setting('search_path') AS path, pg_catalog.current_schemas(false)::pg_catalog.text[] AS schemas`,
      "objects",
    );
    if (!original)
      return yield* Effect.fail(new Error("Could not read the migration search path."));
    yield* db.execute(sql`SET LOCAL search_path = pg_catalog, pg_temp`);
    const result = yield* work(original.schemas);
    // On error the enclosing transaction rolls back the setting along with the read.
    yield* db.execute(sql`SELECT pg_catalog.set_config('search_path', ${original.path}, true)`);
    return result;
  });
}

/** After rollback, sample current candidates, not an exact historical wait graph. */
function sampleLockHolders(db: Db) {
  return db.transaction((tx) =>
    catalogActivity(tx, (schemas) =>
      tx.execute<MigrationClient>(
        sql`
        SELECT ${activityIdentifiers}
        FROM pg_catalog.pg_stat_activity a
        WHERE a.datname = current_database() AND a.pid <> pg_backend_pid()
          AND EXISTS (
            SELECT 1 FROM pg_catalog.pg_locks l
            JOIN pg_catalog.pg_class c ON c.oid = l.relation
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE l.pid = a.pid AND l.granted AND l.locktype = 'relation' AND l.database = a.datid
              AND n.nspname = ANY(${sql.param(schemas)}::name[]) AND c.relkind IN ('r', 'p', 'f', 'm')
          )
        ORDER BY a.pid
      `,
        "objects",
      ),
    ),
  );
}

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
  return catalogActivity(db, () =>
    db.execute<MigrationClient>(
      sql`
    SELECT ${activityIdentifiers}
    FROM pg_catalog.pg_stat_activity a
    WHERE datname = current_database() AND pid <> pg_backend_pid()
      AND ${migrationClientPredicate}
      ORDER BY pid
  `,
      "objects",
    ),
  ).pipe(
    Effect.flatMap((clients) =>
      clients.length ? Effect.fail(new MigrationClientsPresent(clients)) : Effect.void,
    ),
  );
}

function letAutovacuumYield(db: Db, deadline: number) {
  const probe = db.transaction((tx) =>
    Effect.gen(function* () {
      yield* tx.execute(sql`SET LOCAL lock_timeout = '1ms'`);
      const [vacuum] = yield* catalogActivity(tx, (schemas) =>
        tx.execute<{
          deadlock_ms: number;
          schema: string;
          relation: string;
        }>(
          sql`
        SELECT s.setting::int AS deadlock_ms, n.nspname AS schema, c.relname AS relation
        FROM pg_catalog.pg_stat_activity a
        JOIN pg_catalog.pg_locks l ON l.pid = a.pid AND l.database = a.datid
        JOIN pg_catalog.pg_class c ON c.oid = l.relation
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN pg_catalog.pg_settings s
        WHERE a.datname = current_database() AND a.backend_type = 'autovacuum worker'
          AND s.name = 'deadlock_timeout' AND l.granted AND l.mode = 'ShareUpdateExclusiveLock'
          AND c.relkind = 'r' AND n.nspname = ANY(${sql.param(schemas)}::name[])
          AND NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid()
              AND ${migrationClientPredicate}
          )
        ORDER BY l.pid, l.relation LIMIT 1
      `,
          "objects",
        ),
      );
      if (!vacuum) return;
      const wait = vacuum.deadlock_ms + 100; // Time for the worker to release the lock after the signal.
      if (wait >= deadline - performance.now()) return;
      // Widen only this single lock statement, never DDL or a whole migration transaction.
      // This mode conflicts with autovacuum, not ordinary readers or writers, and ONLY
      // prevents walking descendant tables. PostgreSQL decides whether the worker can yield.
      const timeout = `${wait}ms`;
      yield* tx.execute(sql`SELECT pg_catalog.set_config('statement_timeout', ${timeout}, true),
      pg_catalog.set_config('lock_timeout', ${timeout}, true)`);
      yield* tx.execute(sql`LOCK TABLE ONLY ${sql.identifier(vacuum.schema)}.${sql.identifier(vacuum.relation)}
      IN SHARE UPDATE EXCLUSIVE MODE`);
    }),
  );
  return Effect.suspend(() => {
    const remaining = deadline - performance.now();
    return remaining > 1 ? probe.pipe(Effect.timeout(remaining), Effect.ignore) : Effect.void;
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
    const migrationStatements = new Set(
      [...lineage.active, ...lineage.legacy].flatMap(({ sql }) => sql),
    );
    const migrateOnce = db.transaction((tx) =>
      Effect.gen(function* () {
        // Also bound the idle read itself. A timeout rolls back the attempt and
        // the next attempt checks clients again before ever taking the advisory lock.
        yield* tx.execute(sql`SET LOCAL lock_timeout = '1ms'`);
        // Check before looking for the advisory lock, on every attempt. This
        // is not a fence against reconnects; all API instances must stay stopped.
        if (requireIdle) yield* requireIdleDatabase(tx);
        // Serialise the legacy upgrade and its baseline receipt with API startup on any replica.
        const [lock] = yield* tx.execute<{ acquired: boolean }>(
          sql`SELECT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtext('subspace-api-migrations')) AS acquired`,
          "objects",
        );
        if (!lock?.acquired) return false;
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
    let backoff = 100;
    while (deadline === undefined || performance.now() < deadline) {
      const result = yield* Effect.result(migrateOnce);
      let ddlContended = false;
      // The outer transaction has rolled back all DDL, journal writes and partial locks.
      if (Result.isSuccess(result)) {
        if (result.success) return;
      } else {
        if (!isMigrationLockTimeout(result.failure)) return yield* Effect.fail(result.failure);
        ddlContended = migrationStatements.has(result.failure.query);
      }
      const now = performance.now();
      deadline ??= now + retrySeconds * 1000;
      // This is the application's own migration statement, not a session SQL lookup.
      // Exclude the guard and both our and Drizzle's migration history queries.
      if (ddlContended) yield* letAutovacuumYield(db, deadline);
      const remaining = deadline - performance.now();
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
