import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/effect-postgres/migrator";
import { Effect } from "effect";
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

      const scopes = "20261221141231_service_credential_scope";
      if (lineage.active.some(({ name }) => name === scopes) && !applied.includes(scopes)) {
        const [table] = yield* tx.execute<{ present: boolean }>(
          sql`SELECT to_regclass('public.agent_credentials') IS NOT NULL AS present`,
          "objects",
        );
        // The scope migration needs this lock anyway. Take it before any pending DDL can lock
        // users, matching officer enrolment's credential lookup followed by its insert into users.
        if (table?.present)
          yield* tx.execute(sql`LOCK TABLE public.agent_credentials IN ACCESS EXCLUSIVE MODE`);
      }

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
