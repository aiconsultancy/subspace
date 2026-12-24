import { PgClient } from "@effect/sql-pg";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { Exit, Redacted, Scope } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import { sql } from "drizzle-orm";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { migrate } from "drizzle-orm/effect-postgres/migrator";
import { Cause, Effect, Result } from "effect";
import { isSqlError } from "effect/sql/SqlError";
import { fileURLToPath } from "node:url";
import type { Database } from "../db";
import { migrationLineage, migrationPlan, type MigrationStatus } from "./migration-lineage";

import {
  catalogActivity,
  migrationClientPredicate,
  letAutovacuumYield,
  vacuumStatement,
} from "./postgres-migration-activity";
export { migrationClientPredicate } from "./postgres-migration-activity";

export const postgresMigrationsFolder = fileURLToPath(new URL("../../drizzle", import.meta.url));
export const DEFAULT_MIGRATION_LOCK_RETRY_SECONDS = 300;
/** The text whose hashtext names the migration advisory lock, which the migrator takes and the diagnostic reports. */
export const migrationAdvisoryKey = "subspace-api-migrations";
const advisoryKey = sql`pg_catalog.hashtext(${migrationAdvisoryKey}::pg_catalog.text)::pg_catalog.int8`;
type Db = (typeof Database)["Service"];

function appliedNames(db: Db) {
  return Effect.gen(function* () {
    const [journal] = yield* db.execute<{ name: string | null }>(
      sql`SELECT pg_catalog.to_regclass('drizzle.__drizzle_migrations')::pg_catalog.text AS name`,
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

const initialMigrationAdmissionDeadline = (retrySeconds: number) =>
  performance.now() + Math.min(5000, retrySeconds * 1000);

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

/**
 * After rollback, sample current candidates, not an exact historical wait graph: sessions holding a
 * relation lock in the migration schemas, and the holder of the migration advisory lock. The
 * single-bigint advisory lock is stored as objsubid 1, its key's high and low 32 bits as classid and
 * objid; they are compared without multiplying, which would overflow bigint for a negative key.
 */
function sampleLockHolders(db: Db) {
  return db.transaction((tx) =>
    catalogActivity(tx, (schemas) =>
      tx.execute<MigrationClient>(
        sql`
        SELECT ${activityIdentifiers}
        FROM pg_catalog.pg_stat_activity a
        WHERE a.datname = current_database() AND a.pid <> pg_backend_pid()
          AND (EXISTS (
            SELECT 1 FROM pg_catalog.pg_locks l
            JOIN pg_catalog.pg_class c ON c.oid = l.relation
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE l.pid = a.pid AND l.granted AND l.locktype = 'relation' AND l.database = a.datid
              AND n.nspname = ANY(${sql.param(schemas)}::name[]) AND c.relkind IN ('r', 'p', 'f', 'm')
          ) OR EXISTS (
            SELECT 1 FROM pg_catalog.pg_locks l
            WHERE l.pid = a.pid AND l.granted AND l.locktype = 'advisory' AND l.database = a.datid
              AND l.objsubid = 1
              AND l.objid::pg_catalog.int8 = (${advisoryKey} & 4294967295)
              AND l.classid::pg_catalog.int8 = ((${advisoryKey} >> 32) & 4294967295)
          ))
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

/** Bound acquisition, BEGIN and all admission reads, but never interrupt admitted DDL. */
function withAdmission<A, E>(
  deadline: number,
  close: Effect.Effect<void>,
  transaction: (admit: Effect.Effect<void, MigrationLocksBusy>) => Effect.Effect<A, E>,
) {
  return Effect.gen(function* () {
    const timedOut = new MigrationLocksBusy(undefined);
    const remaining = deadline - performance.now();
    if (remaining <= 0) return yield* Effect.fail(timedOut);
    // Each contender checks and changes the state in one synchronous turn.
    // In particular, closing the socket cannot race a later admission.
    let state: "waiting" | "admitted" | "expired" = "waiting";
    const admit = Effect.suspend(() => {
      if (state !== "waiting" || performance.now() >= deadline) return Effect.fail(timedOut);
      state = "admitted";
      return Effect.void;
    });
    const watchdog = Effect.sleep(remaining).pipe(
      Effect.flatMap(() => {
        if (state !== "waiting") return Effect.never;
        state = "expired";
        // The CLI owns this connection and can close its transport even when a
        // transaction-control command is masked by the driver.
        return Effect.andThen(close, Effect.fail(timedOut));
      }),
    );
    return yield* Effect.raceFirst(
      transaction(admit).pipe(
        Effect.catchCause((cause): Effect.Effect<never, E | MigrationLocksBusy> =>
          state === "expired" ? Effect.fail(timedOut) : Effect.failCause(cause),
        ),
      ),
      watchdog,
    );
  });
}

export function migratePostgres(
  db: Db,
  {
    folder = postgresMigrationsFolder,
    retrySeconds = DEFAULT_MIGRATION_LOCK_RETRY_SECONDS,
    requireIdle = false,
    admission,
  }: {
    folder?: string;
    retrySeconds?: number;
    requireIdle?: boolean;
    admission: { firstDeadline?: number; close: Effect.Effect<void> };
  },
) {
  return Effect.gen(function* () {
    const lineage = migrationLineage(folder);
    const eligible = vacuumStatement(lineage);
    const migrateOnce = (admit: Effect.Effect<void, MigrationLocksBusy>) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          // Also bound the idle read itself. A timeout rolls back the attempt and
          // the next attempt checks clients again before ever taking the advisory lock.
          yield* tx.execute(sql`SET LOCAL lock_timeout = '1ms'`);
          // Check before looking for the advisory lock, on every attempt. This
          // is not a fence against reconnects; all API instances must stay stopped.
          if (requireIdle) yield* requireIdleDatabase(tx);
          // Serialise the legacy upgrade and its baseline receipt with API startup on any replica.
          const [lock] = yield* tx.execute<{ acquired: boolean }>(
            sql`SELECT pg_catalog.pg_try_advisory_xact_lock(${advisoryKey}) AS acquired`,
            "objects",
          );
          if (!lock?.acquired) return "busy" as const;
          const applied = (yield* appliedNames(tx)) ?? [];
          const plan = migrationPlan(lineage, applied);
          if (lineage.baseline && plan.pending.length > 0 && plan.unknown > 0)
            return yield* Effect.fail(new Error("The database has unknown migrations."));

          // Drizzle starts with CREATE SCHEMA and may upgrade its own journal
          // before its next read. The transaction is already doing DDL then.
          yield* admit;
          if (plan.bridging) {
            yield* migrate(tx, { migrationsFolder: lineage.legacyFolder });
            const { name, hash, folderMillis } = plan.bridging;
            yield* tx.execute(sql`INSERT INTO drizzle.__drizzle_migrations (name, hash, created_at)
        VALUES (${name}, ${hash}, ${folderMillis})`);
          }
          yield* migrate(tx, { migrationsFolder: folder });
          return "migrated" as const;
        }),
      );
    // Production runs on a dedicated CLI connection. Test fixtures can borrow
    // a pool, where the owner alone can close the transport on interruption.
    const { close } = admission;
    let deadline: number | undefined;
    const firstDeadline =
      admission.firstDeadline ?? initialMigrationAdmissionDeadline(retrySeconds);
    // A retry scheduled for the last millisecond can time out during BEGIN,
    // closing the CLI connection before we can report the lock holders.
    const admissionMargin = 100;
    let backoff = 100;
    while (deadline === undefined || performance.now() + admissionMargin <= deadline) {
      const result = yield* Effect.result(
        withAdmission(deadline ?? firstDeadline, close, migrateOnce),
      );
      let vacuumBlocked = false;
      // The outer transaction has rolled back all DDL, journal writes and partial locks.
      if (Result.isSuccess(result)) {
        if (result.success === "migrated") return;
      } else {
        if (!isMigrationLockTimeout(result.failure)) return yield* Effect.fail(result.failure);
        vacuumBlocked = eligible !== undefined && result.failure.query === eligible;
      }
      const now = performance.now();
      deadline ??= now + retrySeconds * 1000;
      // This is the application's own migration statement, not a session SQL lookup.
      // Exclude the guard and both our and Drizzle's migration history queries.
      if (vacuumBlocked && deadline - now > 2 * admissionMargin) {
        const until = deadline - admissionMargin;
        yield* withAdmission(until, close, () => Effect.ignore(letAutovacuumYield(db, until)));
      }
      const remaining = deadline - performance.now();
      if (remaining <= admissionMargin + 10) break;
      const delay = backoff * (0.5 + Math.random() * 0.5);
      yield* Effect.sleep(Math.min(delay, (remaining - admissionMargin) / 2));
      backoff = Math.min(backoff * 2, 4000);
    }
    const sampled = yield* Effect.result(
      withAdmission(performance.now() + 3000, close, () => sampleLockHolders(db)),
    );
    return yield* Effect.fail(
      new MigrationLocksBusy(Result.isSuccess(sampled) ? sampled.success : undefined),
    );
  });
}

/** Production migrator. Its caller owns the scope, including the post-commit backfill. */
export const openMigratedPostgres = (url: string, retrySeconds: number, requireIdle: boolean) =>
  Effect.gen(function* () {
    // Own the physical connection so an admission timeout can close it. A
    // wedged BEGIN or idle query must not outlive the deadline on a pooled lease.
    const scope = yield* Scope.fork(yield* Effect.scope);
    const close = Scope.close(scope, Exit.void);
    const firstDeadline = initialMigrationAdmissionDeadline(retrySeconds);
    const client = yield* PgClient.makeClient({ url: Redacted.make(url) }).pipe(
      Effect.provide(Reactivity.layer),
      Scope.provide(scope),
      Effect.timeoutOrElse({
        duration: Math.max(0, firstDeadline - performance.now()),
        orElse: () => Effect.andThen(close, Effect.fail(new MigrationLocksBusy(undefined))),
      }),
    );
    const db = yield* PgDrizzle.makeWithDefaults().pipe(
      Effect.provideService(PgClient.PgClient, client),
    );
    yield* migratePostgres(db, {
      retrySeconds,
      requireIdle,
      admission: { firstDeadline, close },
    });
    return db;
  });
