import { expect, test } from "bun:test";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Cause } from "effect";
import { DeadlockError, LockTimeoutError, SqlError } from "effect/sql/SqlError";
import { migrationLineage } from "../src/db/migration-lineage";
import {
  isMigrationLockTimeout,
  postgresMigrationLocks,
  postgresMigrationsFolder,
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

test("PostgreSQL lock preambles name real migrations", () => {
  const lineage = migrationLineage(postgresMigrationsFolder);
  const names = new Set([...lineage.active, ...lineage.legacy].map(({ name }) => name));
  expect(Object.keys(postgresMigrationLocks).filter((name) => !names.has(name))).toEqual([]);
});
