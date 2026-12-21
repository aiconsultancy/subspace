import { expect, test } from "bun:test";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Cause } from "effect";
import { DeadlockError, LockTimeoutError, SqlError } from "effect/sql/SqlError";
import {
  isMigrationLockTimeout,
  migrationLockRetrySeconds,
  migrationRelation,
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

test("lock diagnostics name a relation without printing the failed statement", () => {
  expect(
    migrationRelation('ALTER TABLE "agent_credentials" ADD CONSTRAINT fixture CHECK (true)'),
  ).toBe('"agent_credentials"');
  expect(migrationRelation('CREATE INDEX "test" ON "issue_activity" (id)')).toBe(
    '"issue_activity"',
  );
  expect(migrationRelation("SELECT 'fixture data'")).toBeNull();
});
