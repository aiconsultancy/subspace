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
  constructor() {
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
function reportLockHolders(db: Db) {
  return db
    .execute<{
      backend_type: string | null;
      pid: number;
      state: string | null;
      relations: string[];
    }>(
      sql`
    SELECT a.backend_type, l.pid, a.state, array_agg(DISTINCT c.relname::text ORDER BY c.relname::text) AS relations
    FROM pg_locks l
    JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid AND a.datname = current_database()
    JOIN pg_class c ON c.oid = l.relation
    JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE l.granted AND l.locktype = 'relation' AND l.pid <> pg_backend_pid()
        AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND n.nspname = ANY(current_schemas(false)) AND c.relkind IN ('r', 'p', 'f', 'm')
    GROUP BY a.backend_type, l.pid, a.state
      ORDER BY l.pid
  `,
      "objects",
    )
    .pipe(
      Effect.tap((rows) =>
        Effect.sync(() => {
          if (!rows.length) console.error("No possible relation-lock blockers remain visible.");
          for (const row of rows)
            console.error(`Possible migration lock blocker: ${JSON.stringify(row)}`);
        }),
      ),
    );
}

type MigrationClient = {
  readonly application_name: string | null;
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
    SELECT application_name, host(client_addr) AS client_addr,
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
    const migrateOnce = db.transaction((tx) =>
      Effect.gen(function* () {
        // Serialise the legacy upgrade and its baseline receipt with API startup on any replica.
        yield* tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('subspace-api-migrations'))`);
        // DDL cannot generally request NOWAIT. Use PostgreSQL's minimum positive lock wait for
        // all remaining statements, independent of any writer's deadlock timer. This is not a
        // statement deadline: a migration can still run for as long as it needs once a lock is granted.
        yield* tx.execute(sql`SET LOCAL lock_timeout = '1ms'`);
        // The installer can prove the local service is stopped, not that remote clients have left.
        // Sample before DDL on every attempt. This does not prevent later reconnects.
        if (requireIdle) yield* requireIdleDatabase(tx);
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
      }),
    );
    let deadline: number | undefined;
    let backoff = 100;
    for (;;) {
      const result = yield* Effect.result(migrateOnce);
      if (Result.isSuccess(result)) return;
      // The outer transaction has rolled back all DDL, journal writes and partial locks.
      if (!isMigrationLockTimeout(result.failure)) return yield* Effect.fail(result.failure);
      const now = performance.now();
      deadline ??= now + retrySeconds * 1000;
      const remaining = deadline - now;
      if (remaining <= 0) return yield* Effect.fail(new MigrationLocksBusy());
      // Sleeping up to the deadline still buys a final attempt, not an idle wait before refusal.
      yield* Effect.sleep(Math.min(remaining, backoff * (0.5 + Math.random() * 0.5)));
      backoff = Math.min(backoff * 2, 4000);
    }
  }).pipe(
    Effect.tapError((error) =>
      error instanceof MigrationLocksBusy
        ? reportLockHolders(db).pipe(Effect.timeout("3 seconds"), Effect.ignore)
        : Effect.void,
    ),
  );
}
