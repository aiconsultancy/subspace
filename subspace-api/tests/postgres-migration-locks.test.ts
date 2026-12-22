import { expect, test } from "bun:test";
import { Database as SQLite } from "bun:sqlite";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { PgDialect } from "drizzle-orm/pg-core";
import { Cause } from "effect";
import { join } from "node:path";
import { DeadlockError, LockTimeoutError, SqlError } from "effect/sql/SqlError";
import {
  isMigrationLockTimeout,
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
