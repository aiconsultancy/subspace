import { expect, test } from "bun:test";
import { Database as SQLite } from "bun:sqlite";
import type { SQL } from "drizzle-orm";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { PgDialect } from "drizzle-orm/pg-core";
import { Cause, Effect } from "effect";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DeadlockError, LockTimeoutError, SqlError } from "effect/sql/SqlError";
import {
  isMigrationLockTimeout,
  MigrationLocksBusy,
  migratePostgres,
  migrationClientPredicate,
  migrationLockRetrySeconds,
} from "../src/db/postgres-migrations";

const driverError = (code: string) =>
  Object.assign(new Error("canceling statement due to lock timeout"), { code });
const drizzleError = (cause: Cause.Cause<unknown>) =>
  new EffectDrizzleQueryError({
    query: 'LOCK TABLE "users" IN SHARE ROW EXCLUSIVE MODE',
    params: undefined,
    cause,
  });

test("migration retries the driver's 55P03 through Drizzle's Effect Cause wrapper only", () => {
  const timeout = new SqlError({ reason: new LockTimeoutError({ cause: driverError("55P03") }) });
  const deadlock = new SqlError({ reason: new DeadlockError({ cause: driverError("40P01") }) });
  expect(isMigrationLockTimeout(drizzleError(Cause.fail(timeout)))).toBe(true);
  expect(isMigrationLockTimeout(drizzleError(Cause.fail(deadlock)))).toBe(false);
  expect(isMigrationLockTimeout(driverError("55P03"))).toBe(false);
  expect(isMigrationLockTimeout(drizzleError(Cause.fail(new Error("lock timeout: 55P03"))))).toBe(
    false,
  );
  expect(
    isMigrationLockTimeout(drizzleError(Cause.combine(Cause.fail(timeout), Cause.fail(deadlock)))),
  ).toBe(false);
  expect(
    isMigrationLockTimeout(
      drizzleError(Cause.combine(Cause.fail(timeout), Cause.die(new Error("fixture defect")))),
    ),
  ).toBe(false);
});

test("the migrator returns lock diagnostics as data after rollback on advisory contention", async () => {
  const dialect = new PgDialect();
  const holder = { backend_type: "client backend", pid: 42, state: null, relations: ["users"] };
  let inTransaction = false;
  const db = {
    execute: (query: SQL) =>
      Effect.sync(() => {
        const { sql } = dialect.sqlToQuery(query);
        if (inTransaction) {
          expect(sql).toContain("pg_try_advisory_xact_lock");
          return [{ acquired: false }];
        }
        expect(sql).toContain("pg_catalog.pg_stat_activity");
        return [holder];
      }),
    transaction: (work: (tx: unknown) => Effect.Effect<unknown, unknown>) =>
      Effect.suspend(() => {
        inTransaction = true;
        return work(db).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              inTransaction = false;
            }),
          ),
        );
      }),
  };
  const result = await Effect.runPromise(
    Effect.flip(migratePostgres(db as never, { retrySeconds: 0.001 })),
  );
  expect(result).toBeInstanceOf(MigrationLocksBusy);
  expect((result as MigrationLocksBusy).holders).toEqual([holder]);
});

test.each([
  ["vacuum can yield", 100, ["200ms"]],
  ["no qualifying vacuum", undefined, []],
  ["the retry window is too short", 2000, []],
] as const)("the DDL retry only widens the wait when %s", async (_label, deadlockMs, expected) => {
  const dialect = new PgDialect();
  const timeout = drizzleError(
    Cause.fail(
      new SqlError({
        reason: new LockTimeoutError({ cause: driverError("55P03") }),
      }),
    ),
  );
  const stop = new Error("fixture finished before DDL");
  const configured: unknown[] = [];
  let attempts = 0;
  const db = {
    execute: (query: SQL) =>
      Effect.suspend((): Effect.Effect<unknown[], Error> => {
        const { sql, params } = dialect.sqlToQuery(query);
        if (sql.includes("pg_try_advisory_xact_lock")) return Effect.succeed([{ acquired: true }]);
        if (sql === "SET LOCAL lock_timeout = '1ms'") return Effect.succeed([]);
        if (sql.includes("pg_catalog.pg_settings")) {
          expect(attempts).toBe(2);
          expect(sql).toContain("backend_type = 'autovacuum worker'");
          expect(sql).toContain("AND NOT EXISTS");
          return Effect.succeed(deadlockMs === undefined ? [] : [{ deadlock_ms: deadlockMs }]);
        }
        if (sql.includes("pg_catalog.set_config('lock_timeout'")) {
          configured.push(...params);
          return Effect.succeed([]);
        }
        expect(sql).toContain("to_regclass");
        return Effect.fail(attempts === 1 ? timeout : stop);
      }),
    transaction: (work: (tx: unknown) => Effect.Effect<unknown, unknown>) =>
      Effect.suspend(() => {
        attempts++;
        return work(db);
      }),
  };
  expect(
    await Effect.runPromise(Effect.flip(migratePostgres(db as never, { retrySeconds: 1 }))),
  ).toBe(stop);
  expect(configured).toEqual([...expected]);
});

test("standalone Compose uses the API's migration budget for the health start period", () => {
  const compose = readFileSync(join(import.meta.dir, "..", "compose.yaml"), "utf8");
  const variable = "${SUBSPACE_MIGRATION_LOCK_RETRY_SECONDS:-300}";
  expect(compose).toContain(`SUBSPACE_MIGRATION_LOCK_RETRY_SECONDS: ${variable}`);
  expect(compose).toContain(`start_period: "5m${variable}s"`);
});

test("the PostgreSQL lock retry override is a bounded count of seconds", () => {
  expect(migrationLockRetrySeconds(undefined)).toBe(300);
  expect(migrationLockRetrySeconds("1")).toBe(1);
  expect(migrationLockRetrySeconds("1800")).toBe(1800);
  for (const invalid of ["", "0", "NaN", "1801", "3.0", " 4", "1e2"])
    expect(() => migrationLockRetrySeconds(invalid)).toThrow(
      "SUBSPACE_MIGRATION_LOCK_RETRY_SECONDS",
    );
});

test("the idle check distinguishes hidden role-owned sessions from role-less workers", () => {
  using db = new SQLite(":memory:");
  const { sql } = new PgDialect().sqlToQuery(migrationClientPredicate);
  expect(
    db
      .query(`
    WITH activity(label, backend_type, usesysid) AS (VALUES
      ('client', 'client backend', 1),
      ('hidden client or extension worker', NULL, 2),
      ('visible extension worker', 'pg_cron worker', 3),
      ('visible autovacuum', 'autovacuum worker', NULL),
      ('hidden role-less worker', NULL, NULL)
    )
    SELECT label FROM activity WHERE ${sql} ORDER BY label
  `)
      .values(),
  ).toEqual([["client"], ["hidden client or extension worker"]]);
});

test("the migrator sets a transaction-local 1ms timeout before opening the journal", async () => {
  const dialect = new PgDialect();
  const stop = new Error("fixture stopped before accessing the migration journal");
  const statements: string[] = [];
  const tx = {
    execute: (query: SQL) =>
      Effect.suspend(() => {
        const { sql } = dialect.sqlToQuery(query);
        statements.push(sql);
        return sql.includes("to_regclass") ? Effect.fail(stop) : Effect.succeed([]);
      }),
  };
  const db = {
    transaction: (work: (transaction: typeof tx) => Effect.Effect<unknown>) => work(tx),
  };

  expect(await Effect.runPromise(Effect.flip(migratePostgres(db as never)))).toBe(stop);
  expect(statements.at(-2)).toBe("SET LOCAL lock_timeout = '1ms'");
  expect(statements.at(-1)).toContain("to_regclass('drizzle.__drizzle_migrations')");
});

test("the migration CLI reports invalid PostgreSQL configuration before opening a connection", () => {
  const done = Bun.spawnSync(["bun", "scripts/migrate.ts"], {
    cwd: join(import.meta.dir, ".."),
    env: {
      PATH: process.env.PATH,
      DATABASE_URL: "postgresql://fixture@127.0.0.1:1/fixture",
      SUBSPACE_MIGRATION_LOCK_RETRY_SECONDS: "invalid",
    },
  });
  expect(done.exitCode).toBe(5);
  expect(done.stderr.toString()).toContain(
    "SUBSPACE_MIGRATION_LOCK_RETRY_SECONDS must be an integer from 1 to 1800",
  );
});
