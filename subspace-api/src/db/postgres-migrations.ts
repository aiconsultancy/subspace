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
type LockMode = "SHARE ROW EXCLUSIVE" | "ACCESS EXCLUSIVE";

/** Optional NOWAIT preflight for hot tables: the transaction timeout also protects unlisted DDL. */
export const postgresMigrationLocks: Readonly<Record<string, Readonly<Record<string, LockMode>>>> =
  {
    "20261221131043_service_agents": {
      organisations: "SHARE ROW EXCLUSIVE",
      users: "SHARE ROW EXCLUSIVE",
      projects: "SHARE ROW EXCLUSIVE",
    },
    "20261221141231_service_credential_scope": { agent_credentials: "ACCESS EXCLUSIVE" },
    "20261221160459_service_identity_switch": {
      users: "SHARE ROW EXCLUSIVE",
      agent_credentials: "SHARE ROW EXCLUSIVE",
    },
  };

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

const LOCK_ATTEMPTS = 60;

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

function acquireMigrationLocks(db: Db, pending: readonly string[]) {
  return Effect.gen(function* () {
    const locks = new Map<string, LockMode>();
    for (const name of pending) {
      for (const [table, mode] of Object.entries(postgresMigrationLocks[name] ?? {})) {
        if (locks.get(table) !== "ACCESS EXCLUSIVE") locks.set(table, mode);
      }
    }
    // A fresh install can create these tables without contending with existing writers. Probe
    // through the current search_path, just like the unqualified DDL below.
    for (const [table, mode] of locks) {
      const [row] = yield* db.execute<{ present: boolean }>(
        sql`SELECT to_regclass(${table}) IS NOT NULL AS present`,
        "objects",
      );
      if (row?.present)
        yield* db.execute(sql`LOCK TABLE ${sql.identifier(table)} IN ${sql.raw(mode)} MODE NOWAIT`);
    }
  });
}

export function migratePostgres(db: Db, folder = postgresMigrationsFolder) {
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
        if (lineage.baseline && plan.pending > 0 && plan.unknown > 0)
          return yield* Effect.fail(new Error("The database has unknown migrations."));

        yield* acquireMigrationLocks(tx, plan.pendingNames);

        if (plan.bridging) {
          yield* migrate(tx, { migrationsFolder: lineage.legacyFolder });
          const { name, hash, folderMillis } = plan.bridging;
          yield* tx.execute(sql`INSERT INTO drizzle.__drizzle_migrations (name, hash, created_at)
        VALUES (${name}, ${hash}, ${folderMillis})`);
        }
        yield* migrate(tx, { migrationsFolder: folder });
      }),
    );
    for (let attempt = 1; attempt <= LOCK_ATTEMPTS; attempt++) {
      const result = yield* Effect.result(migrateOnce);
      if (Result.isSuccess(result)) return;
      // The outer transaction has rolled back all DDL, journal writes and partial locks.
      if (!isMigrationLockTimeout(result.failure)) return yield* Effect.fail(result.failure);
      if (attempt === LOCK_ATTEMPTS) return yield* Effect.fail(new MigrationLocksBusy());
      yield* Effect.sleep("100 millis");
    }
  });
}
