/**
 * SUB-174 to-do 53, part (5): whom the PostgreSQL migration admission names when the migration
 * advisory lock runs out. The blocker is observed in pg_locks, never assumed from a sleep.
 */
import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { applyMigrations, isolatedDatabase, testDatabase } from "./entra-stack";
import { postgresMigrationsFolder } from "../src/db/postgres-migrations";

const apiRoot = join(import.meta.dir, "..");
const serviceAgents = "20261221131043_service_agents";
type Fixture = Awaited<ReturnType<typeof isolatedDatabase>>;

/** A database migrated up to, not including, the named migration. */
async function migratedBefore(before: string, work: (database: Fixture) => Promise<void>) {
  const database = await isolatedDatabase("migration_advisory", false);
  const prior = await mkdtemp(join(tmpdir(), "subspace-migration-advisory-"));
  try {
    for (const name of await readdir(postgresMigrationsFolder))
      if (/^\d/u.test(name) && name < before)
        await symlink(join(postgresMigrationsFolder, name), join(prior, name), "dir");
    await applyMigrations(database.url, prior);
    await work(database);
  } finally {
    await database.drop();
    await rm(prior, { recursive: true });
  }
}

/** scripts/migrate.ts against url, as a deployment runs it: its exit code and its stderr lines. */
async function migrateCommand(url: string, retrySeconds: number) {
  const migrate = Bun.spawn(["bun", "scripts/migrate.ts"], {
    cwd: apiRoot,
    env: {
      PATH: process.env.PATH,
      DATABASE_URL: url,
      SUBSPACE_MIGRATION_LOCK_RETRY_SECONDS: String(retrySeconds),
    },
    stderr: "pipe",
    signal: AbortSignal.timeout((retrySeconds + 15) * 1000),
  });
  const [code, stderr] = await Promise.all([migrate.exited, new Response(migrate.stderr).text()]);
  return { code, lines: stderr.split("\n") };
}

test.skipIf(!testDatabase)(
  "advisory-lock exhaustion names the advisory holder, with the same fields only",
  async () => {
    await migratedBefore(serviceAgents, async (database) => {
      const { client } = database;
      const [self] = (
        await client.query<{ pid: number }>("SELECT pg_catalog.pg_backend_pid() AS pid")
      ).rows;
      const holderPid = self?.pid ?? 0;
      expect(holderPid).toBeGreaterThan(0);
      await client.query("SET application_name = 'fixture advisory holder'");
      await client.query(
        "SELECT pg_catalog.pg_advisory_lock(pg_catalog.hashtext('subspace-api-migrations'))",
      );
      // The holder's last statement, which no report may repeat.
      await client.query("SELECT 'fixture holder query text is private'");
      // The real blocker, seen from another connection so that this read's own catalog locks are
      // not the holder's: it holds the migration advisory lock, and no relation lock.
      const observer = new pg.Client({ connectionString: database.url });
      await observer.connect();
      try {
        const observed = await observer.query<{ locktype: string; granted: boolean }>(
          `SELECT locktype, granted FROM pg_catalog.pg_locks
           WHERE pid = $1 AND locktype IN ('advisory', 'relation') AND database = (
             SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())`,
          [holderPid],
        );
        expect(observed.rows).toEqual([{ locktype: "advisory", granted: true }]);
      } finally {
        await observer.end();
      }

      const { code, lines } = await migrateCommand(database.url, 1);
      expect(code).toBe(4);
      const prefix = "Possible migration lock blocker: ";
      const named = lines
        .filter((line) => line.startsWith(prefix))
        .map((line) => JSON.parse(line.slice(prefix.length)) as Record<string, unknown>);
      expect(named.map((row) => row.pid)).toContain(holderPid);
      for (const row of named)
        expect(Object.keys(row).sort()).toEqual(["backend_start", "client_addr", "pid"]);
      const all = lines.join("\n");
      expect(all).not.toContain("fixture advisory holder");
      expect(all).not.toContain("fixture holder query text is private");
    });
  },
  30_000,
);
