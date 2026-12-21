import { sql } from "drizzle-orm";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { migrate } from "drizzle-orm/effect-postgres/migrator";
import { Cause, Effect, Result } from "effect";
import { isSqlError } from "effect/sql/SqlError";
import { fileURLToPath } from "node:url";
import type { Database } from "../db";
import { type MigrationLockMode, migrationLineage, migrationPlan } from "./migration-lineage";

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

const LOCK_ATTEMPTS = 30;

export class MigrationLocksBusy extends Error {
  constructor() {
    super(
      "Could not acquire PostgreSQL migration locks after bounded retries. Let active writes finish and retry the upgrade.",
    );
    this.name = "MigrationLocksBusy";
  }
}

/** Retry only a PostgreSQL lock timeout, never a defect or a different failure in a combined cause. */
export function isMigrationLockTimeout(error: unknown): boolean {
  const visiting = new Set<object>();
  function walk(value: unknown): boolean {
    if (typeof value !== "object" || value === null || visiting.has(value)) return false;
    visiting.add(value);
    try {
      if (value instanceof EffectDrizzleQueryError) return walk(value.cause);
      if (Cause.isCause(value))
        return (
          value.reasons.length > 0 &&
          value.reasons.every((reason) => Cause.isFailReason(reason) && walk(reason.error))
        );
      if (isSqlError(value)) return walk(value.reason.cause);
      if ("code" in value) return value.code === "55P03";
      return value instanceof Error && walk(value.cause);
    } finally {
      visiting.delete(value);
    }
  }
  return walk(error);
}

function acquireMigrationLocks(db: Db, locks: ReadonlyMap<string, MigrationLockMode>) {
  return Effect.gen(function* () {
    if (!locks.size) return;
    const tables: [string, MigrationLockMode][] = [];
    // A fresh install can create these tables without contending with existing writers. Probe
    // through the current search_path, just like the unqualified DDL below.
    for (const [table, mode] of locks) {
      const [row] = yield* db.execute<{ present: boolean }>(
        sql`SELECT to_regclass(${table}) IS NOT NULL AS present`,
        "objects",
      );
      if (row?.present) tables.push([table, mode]);
    }
    if (!tables.length) return;
    tables.sort(
      (a, b) => Number(b[1] === "ACCESS EXCLUSIVE") - Number(a[1] === "ACCESS EXCLUSIVE"),
    );
    for (let attempt = 1; attempt <= LOCK_ATTEMPTS; attempt++) {
      const acquired = yield* Effect.result(
        db.transaction((savepoint) =>
          Effect.gen(function* () {
            const [settings] = yield* savepoint.execute<{ previous: string; timeout: number }>(
              sql`
          SELECT current_setting('lock_timeout') AS previous,
                 LEAST(50, FLOOR(EXTRACT(EPOCH FROM current_setting('deadlock_timeout')::interval) * 100))::int AS timeout
        `,
              "objects",
            );
            const timeout = settings!.timeout;
            yield* savepoint.execute(
              sql`SELECT set_config('lock_timeout', ${`${Math.max(timeout, 1)}ms`}, true)`,
            );
            for (const [table, mode] of tables) {
              // With a sub-10ms deadlock budget PostgreSQL cannot express a useful shorter timeout.
              yield* savepoint.execute(
                sql`LOCK TABLE ${sql.identifier(table)} IN ${sql.raw(mode)} MODE${timeout === 0 ? sql` NOWAIT` : sql.empty()}`,
              );
            }
            yield* savepoint.execute(
              sql`SELECT set_config('lock_timeout', ${settings!.previous}, true)`,
            );
          }),
        ),
      );
      if (Result.isSuccess(acquired)) return;
      const error = acquired.failure;
      // The nested transaction has rolled back its savepoint and released its partial locks.
      if (!isMigrationLockTimeout(error)) return yield* Effect.fail(error);
      if (attempt === LOCK_ATTEMPTS) return yield* Effect.fail(new MigrationLocksBusy());
      yield* Effect.sleep("100 millis");
    }
  });
}

export function migratePostgres(db: Db, folder = postgresMigrationsFolder) {
  return db.transaction((tx) =>
    Effect.gen(function* () {
      // Serialise the legacy upgrade and its baseline receipt with API startup on any replica.
      yield* tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('subspace-api-migrations'))`);
      const lineage = migrationLineage(folder);
      const applied = (yield* appliedNames(tx)) ?? [];
      const plan = migrationPlan(lineage, applied);
      if (lineage.baseline && plan.pending > 0 && plan.unknown > 0)
        return yield* Effect.fail(new Error("The database has unknown migrations."));

      yield* acquireMigrationLocks(tx, plan.pendingLocks);

      if (plan.bridging) {
        yield* migrate(tx, { migrationsFolder: lineage.legacyFolder });
        const { name, hash, folderMillis } = plan.bridging;
        yield* tx.execute(sql`INSERT INTO drizzle.__drizzle_migrations (name, hash, created_at)
        VALUES (${name}, ${hash}, ${folderMillis})`);
      }
      yield* migrate(tx, { migrationsFolder: folder });
    }),
  );
}
