import { sql } from "drizzle-orm";
import { Effect } from "effect";
import type { Database } from "../db";
import type { migrationLineage } from "./migration-lineage";

type Db = (typeof Database)["Service"];

/** Within a transaction, do not resolve catalog helpers or operators through user schemas. */
export function catalogActivity<A, E>(db: Db, work: (schemas: string[]) => Effect.Effect<A, E>) {
  return Effect.gen(function* () {
    const [original] = yield* db.execute<{ path: string; schemas: string[] }>(
      sql`SELECT pg_catalog.current_setting('search_path') AS path, pg_catalog.current_schemas(false)::pg_catalog.text[] AS schemas`,
      "objects",
    );
    if (!original)
      return yield* Effect.fail(new Error("Could not read the migration search path."));
    yield* db.execute(sql`SET LOCAL search_path = pg_catalog, pg_temp`);
    const result = yield* work(original.schemas);
    // On error the enclosing transaction rolls back the setting along with the read.
    yield* db.execute(sql`SELECT pg_catalog.set_config('search_path', ${original.path}, true)`);
    return result;
  });
}

// Non-members can see usesysid, but not backend_type. Treat a hidden role-owned
// session as a client: it could also be an extension worker. Hidden role-less
// processes (such as autovacuum) are not client sessions.
export const migrationClientPredicate = sql`(
  backend_type = 'client backend' OR (backend_type IS NULL AND usesysid IS NOT NULL)
)`;

// Only this reviewed, single-table constraint change may ask PostgreSQL
// to yield a vacuum. Other statements retain the normal 1 ms lock wait.
const scopeMigrationDigest = "dbe0b6e8c369f3f83c1d6c3a88e9fa5d1db31f691a21c29e7cb860e7a375decf";
export function vacuumStatement(lineage: ReturnType<typeof migrationLineage>) {
  const scope = lineage.active.find(({ hash }) => hash === scopeMigrationDigest);
  return scope?.sql.length === 1 ? scope.sql[0] : undefined;
}
export function letAutovacuumYield(db: Db, deadline: number) {
  return db.transaction((tx) =>
    Effect.gen(function* () {
      yield* tx.execute(sql`SET LOCAL lock_timeout = '1ms'`);
      // Resolve the DDL's name using the restored migration path, not the
      // trusted path used to look at the activity and lock catalogs.
      const [resolved] = yield* tx.execute<{ oid: number | null }>(
        sql`SELECT pg_catalog.to_regclass('public.agent_credentials')::pg_catalog.oid AS oid
          WHERE pg_catalog.to_regclass('agent_credentials') OPERATOR(pg_catalog.=) pg_catalog.to_regclass('public.agent_credentials')`,
        "objects",
      );
      if (!resolved?.oid) return;
      const [vacuum] = yield* catalogActivity(tx, () =>
        tx.execute<{
          deadlock_ms: number;
          schema: string;
          relation: string;
        }>(
          sql`
        SELECT s.setting::int AS deadlock_ms, n.nspname AS schema, c.relname AS relation
        FROM pg_catalog.pg_stat_activity a
        JOIN pg_catalog.pg_locks l ON l.pid = a.pid AND l.database = a.datid
        JOIN pg_catalog.pg_class c ON c.oid = l.relation
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN pg_catalog.pg_settings s
        WHERE a.datname = current_database() AND a.backend_type = 'autovacuum worker'
          AND s.name = 'deadlock_timeout' AND l.granted AND l.mode = 'ShareUpdateExclusiveLock'
          AND c.relkind = 'r' AND NOT c.relhassubclass AND l.relation = ${resolved.oid}::oid
          AND NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid()
              AND ${migrationClientPredicate}
          )
        ORDER BY l.pid, l.relation LIMIT 1
      `,
          "objects",
        ),
      );
      if (!vacuum) return;
      const wait = vacuum.deadlock_ms + 100; // Time for the worker to release the lock after the signal.
      if (wait >= deadline - performance.now()) return;
      // Widen only this single lock statement, never DDL or a whole migration transaction.
      // This mode conflicts with autovacuum, not ordinary readers or writers, and ONLY
      // prevents walking descendant tables. PostgreSQL decides whether the worker can yield.
      const timeout = `${wait}ms`;
      yield* tx.execute(sql`SELECT pg_catalog.set_config('statement_timeout', ${timeout}, true),
      pg_catalog.set_config('lock_timeout', ${timeout}, true)`);
      yield* tx.execute(sql`LOCK TABLE ONLY ${sql.identifier(vacuum.schema)}.${sql.identifier(vacuum.relation)}
      IN SHARE UPDATE EXCLUSIVE MODE`);
    }),
  );
}
