import { expect, test } from "bun:test";
import { Database as SQLite } from "bun:sqlite";
import type { SQL } from "drizzle-orm";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { PgDialect } from "drizzle-orm/pg-core";
import { Cause, Effect } from "effect";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DeadlockError, LockTimeoutError, SqlError } from "effect/sql/SqlError";
import { migrationLineage } from "../src/db/migration-lineage";
import {
  isMigrationLockTimeout,
  MigrationLocksBusy,
  migratePostgres,
  migrationClientPredicate,
  migrationLockRetrySeconds,
  postgresMigrationsFolder,
} from "../src/db/postgres-migrations";

const driverError = (code: string) =>
  Object.assign(new Error("canceling statement due to lock timeout"), { code });
const drizzleError = (
  cause: Cause.Cause<unknown>,
  query = 'LOCK TABLE "users" IN SHARE ROW EXCLUSIVE MODE',
) =>
  new EffectDrizzleQueryError({
    query,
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

const path = { path: "public, pg_catalog", schemas: ["public"] };
const lockTimeout = (query: string) =>
  drizzleError(
    Cause.fail(new SqlError({ reason: new LockTimeoutError({ cause: driverError("55P03") }) })),
    query,
  );

test.each([false, true])(
  "the migrator returns exhaustion data only after rollback (idle guard: %s)",
  async (requireIdle) => {
    const dialect = new PgDialect();
    const holder = { pid: 42, client_addr: null, backend_start: null };
    const steps: string[] = [];
    let transaction = 0;
    const db = {
      execute: (query: SQL) =>
        Effect.suspend((): Effect.Effect<unknown[], Error> => {
          const { sql } = dialect.sqlToQuery(query);
          steps.push(sql);
          if (sql.includes("pg_catalog.current_setting('search_path')"))
            return Effect.succeed([path]);
          if (sql.includes("SET LOCAL") || sql.includes("pg_catalog.set_config('search_path'"))
            return Effect.succeed([]);
          if (transaction === 1) {
            if (requireIdle) {
              expect(sql).toContain("pg_catalog.pg_stat_activity");
              return Effect.fail(lockTimeout(sql));
            }
            expect(sql).toContain("pg_try_advisory_xact_lock");
            return Effect.succeed([{ acquired: false }]);
          }
          expect(sql).toContain("pg_catalog.pg_stat_activity");
          return Effect.succeed([holder]);
        }),
      transaction: (work: (tx: unknown) => Effect.Effect<unknown, unknown>) =>
        Effect.suspend(() => {
          transaction++;
          return work(db).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                steps.push("settled");
              }),
            ),
          );
        }),
    };
    const result = await Effect.runPromise(
      Effect.flip(migratePostgres(db as never, { retrySeconds: 0.001, requireIdle })),
    );
    expect(result).toBeInstanceOf(MigrationLocksBusy);
    expect((result as MigrationLocksBusy).holders).toEqual([holder]);
    expect(steps[0]).toBe("SET LOCAL lock_timeout = '1ms'");
    expect(
      steps
        .slice(steps.indexOf("settled") + 1)
        .some((query) => query.includes("pg_catalog.pg_stat_activity")),
    ).toBe(true);
    if (requireIdle) expect(steps.join("\n")).not.toContain("pg_try_advisory_xact_lock");
  },
);

test.each([
  ["a DDL lock timed out", "ddl", 100, true, ["200ms", "200ms"]],
  ["the retry window is too short", "ddl", 2000, true, []],
  ["the application journal timed out", "journal", 100, false, []],
  ["Drizzle's journal timed out", "drizzle", 100, false, []],
] as const)(
  "the vacuum probe is scoped when %s",
  async (_label, failure, deadlockMs, probe, expected) => {
    const dialect = new PgDialect();
    const [first] = migrationLineage(postgresMigrationsFolder).active;
    const stop = new Error("fixture finished before a second DDL attempt");
    const configured: unknown[] = [];
    let attempts = 0,
      probes = 0,
      locks = 0;
    const session = {
      execute: (query: SQL) => {
        const { sql } = dialect.sqlToQuery(query);
        return sql === first!.sql[0] ? Effect.fail(lockTimeout(sql)) : Effect.succeed([]);
      },
      objects: (query: SQL) => {
        const { sql } = dialect.sqlToQuery(query);
        return failure === "drizzle" && sql.includes("select id, hash")
          ? Effect.fail(lockTimeout(sql))
          : Effect.succeed([]);
      },
      transaction: (
        work: (tx: unknown) => Effect.Effect<unknown, unknown>,
      ): Effect.Effect<unknown, unknown> => work(session),
    };
    const db = {
      session,
      execute: (query: SQL) =>
        Effect.suspend((): Effect.Effect<unknown[], Error> => {
          const { sql, params } = dialect.sqlToQuery(query);
          if (sql.includes("pg_try_advisory_xact_lock")) {
            attempts++;
            return Effect.succeed([{ acquired: true }]);
          }
          if (sql.includes("pg_catalog.current_setting('search_path')"))
            return Effect.succeed([path]);
          if (sql.includes("SET LOCAL") || sql.includes("pg_catalog.set_config('search_path'"))
            return Effect.succeed([]);
          if (sql.includes("pg_catalog.pg_settings")) {
            probes++;
            expect(attempts).toBe(1);
            expect(sql).toContain("backend_type = 'autovacuum worker'");
            expect(sql).toContain("AND NOT EXISTS");
            return Effect.succeed([
              { deadlock_ms: deadlockMs, schema: "public", relation: "fixture_vacuum" },
            ]);
          }
          if (sql.includes("pg_catalog.set_config('statement_timeout'")) {
            configured.push(...params);
            return Effect.succeed([]);
          }
          if (sql.includes('LOCK TABLE ONLY "public"."fixture_vacuum"')) {
            locks++;
            return Effect.succeed([]);
          }
          expect(sql).toContain("to_regclass");
          if (attempts === 2) return Effect.fail(stop);
          return failure === "journal"
            ? Effect.fail(lockTimeout(sql))
            : Effect.succeed([{ name: null }]);
        }),
      transaction: (work: (tx: unknown) => Effect.Effect<unknown, unknown>) =>
        Effect.suspend(() => work(db)),
    };
    expect(
      await Effect.runPromise(Effect.flip(migratePostgres(db as never, { retrySeconds: 1 }))),
    ).toBe(stop);
    expect(configured).toEqual([...expected]);
    expect(probes).toBe(probe ? 1 : 0);
    expect(locks).toBe(expected.length ? 1 : 0);
  },
);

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
  const restored: unknown[] = [];
  const tx = {
    execute: (query: SQL) =>
      Effect.suspend((): Effect.Effect<unknown[], Error> => {
        const { sql, params } = dialect.sqlToQuery(query);
        statements.push(sql);
        if (sql.includes("pg_catalog.current_setting('search_path')"))
          return Effect.succeed([path]);
        if (sql.includes("pg_catalog.set_config('search_path'")) restored.push(...params);
        if (sql.includes("pg_try_advisory_xact_lock")) return Effect.succeed([{ acquired: true }]);
        return sql.includes("to_regclass") ? Effect.fail(stop) : Effect.succeed([]);
      }),
  };
  const db = {
    transaction: (work: (transaction: typeof tx) => Effect.Effect<unknown>) => work(tx),
  };

  expect(
    await Effect.runPromise(Effect.flip(migratePostgres(db as never, { requireIdle: true }))),
  ).toBe(stop);
  expect(statements[0]).toBe("SET LOCAL lock_timeout = '1ms'");
  expect(statements[2]).toBe("SET LOCAL search_path = pg_catalog, pg_temp");
  expect(statements[3]).toContain("pg_catalog.pg_stat_activity");
  expect(statements[4]).toContain("pg_catalog.set_config('search_path'");
  expect(restored).toEqual([path.path]);
  expect(statements[5]).toContain("pg_try_advisory_xact_lock");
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
