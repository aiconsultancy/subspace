import { Database as Sqlite } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { migrationLineage } from "../src/db/migration-lineage";
import { migratePostgres, postgresMigrationsFolder } from "../src/db/postgres-migrations";
import {
  migrateSqlite,
  sqliteMigrationsFolder,
  sqliteMigrationStatus,
} from "../src/db/sqlite-migrations";
import { applyMigrations, isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

const baseline = "20261205104000_baseline";

/** A database from before the fleet change, with its normal migration ledger. */
async function earlierMigrations(folder: string, target: string) {
  const { legacy, legacyFolder } = migrationLineage(folder);
  for (const { name } of legacy.filter(
    ({ name }) => name.endsWith("_human-approval-rules") || name < "20261205000000",
  ))
    await symlink(join(legacyFolder, name), join(target, name), "dir");
}

const seedOrganisation =
  "INSERT INTO organisations (provider, external_id) VALUES ('dev', 'fixture-before-baseline')";
const organisations = "SELECT external_id FROM organisations";
const countReceipts = (table: string) =>
  `SELECT count(*) AS count FROM ${table} WHERE name = '${baseline}'`;

test("SQLite installs the baseline and later migrations, and upgrades legacy databases in place", async () => {
  const fresh = await isolatedSqliteDatabase();
  const earlier = await mkdtemp(join(tmpdir(), "subspace-legacy-sqlite-"));
  const old = join(earlier, "legacy.db");
  try {
    await earlierMigrations(sqliteMigrationsFolder, earlier);
    await Effect.runPromise(migrateSqlite(old, earlier));
    using legacy = new Sqlite(old);
    legacy.exec(seedOrganisation);
    expect(
      (await Effect.runPromise(sqliteMigrationStatus(old, sqliteMigrationsFolder))).pending.length,
    ).toBeGreaterThan(1);
    for (let attempt = 0; attempt < 2; attempt++)
      await Effect.runPromise(migrateSqlite(old, sqliteMigrationsFolder));
    expect(legacy.query(organisations).all()).toEqual([{ external_id: "fixture-before-baseline" }]);
    expect(legacy.query(countReceipts("__drizzle_migrations")).get()).toEqual({ count: 1 });
    expect(await Effect.runPromise(sqliteMigrationStatus(old, sqliteMigrationsFolder))).toEqual({
      pending: [],
      unknown: 0,
    });
    using clean = new Sqlite(fresh.path, { readonly: true });
    expect(clean.query("SELECT name FROM __drizzle_migrations ORDER BY created_at").all()).toEqual(
      migrationLineage(sqliteMigrationsFolder).active.map(({ name }) => ({ name })),
    );
  } finally {
    await fresh.drop();
    await rm(earlier, { recursive: true, force: true });
  }
});

test.skipIf(!testDatabase)(
  "PostgreSQL installs the baseline and later migrations, and upgrades legacy databases in place",
  async () => {
    const fresh = await isolatedDatabase("baseline_fresh");
    const old = await isolatedDatabase("baseline_legacy", false);
    const earlier = await mkdtemp(join(tmpdir(), "subspace-legacy-postgres-"));
    try {
      await earlierMigrations(postgresMigrationsFolder, earlier);
      await applyMigrations(old.url, earlier);
      await old.client.query(seedOrganisation);
      const migrate = () =>
        Effect.runPromise(
          Effect.flatMap(Database, (db) =>
            migratePostgres(db, { admission: { close: Effect.void } }),
          ).pipe(Effect.provide(databaseLayer(old.url))),
        );
      await Promise.all([migrate(), migrate()]);
      expect((await old.client.query(organisations)).rows).toEqual([
        { external_id: "fixture-before-baseline" },
      ]);
      expect((await old.client.query(countReceipts("drizzle.__drizzle_migrations"))).rows).toEqual([
        { count: "1" },
      ]);
      expect(
        (
          await fresh.client.query(
            "SELECT name FROM drizzle.__drizzle_migrations ORDER BY created_at",
          )
        ).rows,
      ).toEqual(migrationLineage(postgresMigrationsFolder).active.map(({ name }) => ({ name })));
    } finally {
      await Promise.all([fresh.drop(), old.drop(), rm(earlier, { recursive: true, force: true })]);
    }
  },
);
