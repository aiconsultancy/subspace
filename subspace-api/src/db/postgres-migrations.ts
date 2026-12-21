import { sql } from "drizzle-orm";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { migrate } from "drizzle-orm/effect-postgres/migrator";
import { Cause, Effect, Result } from "effect";
import { isSqlError } from "effect/sql/SqlError";
import { fileURLToPath } from "node:url";
import type { Database } from "../db";
import { migrationLineage, migrationPlan } from "./migration-lineage";

export const postgresMigrationsFolder = fileURLToPath(new URL("../../drizzle", import.meta.url));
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
  return Effect.map(
    appliedNames(db),
    (applied) => applied && migrationPlan(migrationLineage(postgresMigrationsFolder), applied),
  );
}

/** Time budget starts at the first lock refusal, not when uncontended DDL starts. */
export function migrationLockRetrySeconds(setting: string | undefined) {
  if (setting === undefined) return 300;
  if (!/^[1-9][0-9]{0,3}$/u.test(setting) || Number(setting) > 1800)
    throw new Error("SUBSPACE_MIGRATION_LOCK_RETRY_SECONDS must be an integer from 1 to 1800.");
  return Number(setting);
}

export class MigrationLocksBusy extends Error {
  constructor(readonly relation: string | null) {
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

export function migrationRelation(query: string) {
  // Recognise common DDL targets without logging the statement or interpolating it into SQL.
  const identifier = String.raw`(?:"[\w]+"|[a-z_][\w$]*)(?:\.(?:"[\w]+"|[a-z_][\w$]*))?`;
  const ddl = String.raw`(?:ALTER\s+TABLE\s+(?:ONLY\s+)?|CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:${identifier}\s+)?ON\s+|LOCK\s+TABLE\s+)`;
  return (
    new RegExp(String.raw`^\s*${ddl}(${identifier})(?=\s|\(|$)`, "iu").exec(query)?.[1] ?? null
  );
}

/** Sample current candidates after rollback, on an independent connection. It is not a wait graph. */
export function migrationBlockers(db: Db, relation: string | null) {
  return db.execute<{
    backend_type: string | null;
    pid: number;
    state: string | null;
    relation: string;
  }>(
    sql`
    SELECT DISTINCT a.backend_type, l.pid, a.state, n.nspname || '.' || c.relname AS relation
    FROM pg_locks l
    JOIN pg_stat_activity a ON a.pid = l.pid AND a.datname = current_database()
    JOIN pg_class c ON c.oid = l.relation
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE l.granted AND l.locktype = 'relation' AND l.pid <> pg_backend_pid()
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND (${relation}::text IS NULL OR l.relation = to_regclass(${relation}::text))
    ORDER BY relation, l.pid LIMIT 30
  `,
    "objects",
  );
}

export function migratePostgres(
  db: Db,
  folder = postgresMigrationsFolder,
  retrySeconds = migrationLockRetrySeconds(undefined),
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
    let lastRelation: string | null = null;
    let backoff = 100;
    while (deadline === undefined || performance.now() < deadline) {
      const result = yield* Effect.result(migrateOnce);
      if (Result.isSuccess(result)) return;
      // The outer transaction has rolled back all DDL, journal writes and partial locks.
      if (!isMigrationLockTimeout(result.failure)) return yield* Effect.fail(result.failure);
      lastRelation = migrationRelation(result.failure.query);
      const now = performance.now();
      deadline ??= now + retrySeconds * 1000;
      const delay = Math.min(deadline - now, backoff * (0.5 + Math.random() * 0.5));
      if (delay > 0) yield* Effect.sleep(delay);
      backoff = Math.min(backoff * 2, 4000);
    }
    return yield* Effect.fail(new MigrationLocksBusy(lastRelation));
  });
}
