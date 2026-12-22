import { expect, test } from "bun:test";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { mkdir, mkdtemp, open, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { Database, databaseLayer } from "../src/db";
import { migrationLineage } from "../src/db/migration-lineage";
import {
  isMigrationLockTimeout,
  migratePostgres,
  postgresMigrationsFolder,
} from "../src/db/postgres-migrations";
import { keyOnlySubject } from "../src/identity";
import { applyMigrations, isolatedDatabase, testDatabase } from "./entra-stack";

const apiRoot = join(import.meta.dir, "..");
const production = "ab90288caae478072d5ceb308d28290e3cd19bda";
const serviceAgents = "20261221131043_service_agents";
type Fixture = Awaited<ReturnType<typeof isolatedDatabase>>;
type Db = (typeof Database)["Service"];
type Before = { before: string } | { revision: string };

async function upgradedFrom(start: Before, work: (fixture: Fixture) => Promise<void>) {
  const database = await isolatedDatabase("service_upgrade", false);
  const prior = await mkdtemp(join(tmpdir(), "subspace-service-upgrade-"));
  try {
    if ("revision" in start) {
      const archive = Bun.spawnSync(["git", "archive", start.revision, "subspace-api/drizzle"], {
        cwd: join(apiRoot, ".."),
      });
      if (archive.exitCode !== 0)
        throw new Error(`The upgrade fixture needs Git commit ${start.revision}.`);
      const extract = Bun.spawnSync(["tar", "-xf", "-", "-C", prior, "--strip-components", "2"], {
        stdin: archive.stdout,
      });
      if (extract.exitCode !== 0) throw new Error("Could not unpack the historical migrations.");
    } else {
      for (const name of await readdir(postgresMigrationsFolder)) {
        if (/^\d/u.test(name) && name < start.before)
          await symlink(join(postgresMigrationsFolder, name), join(prior, name), "dir");
      }
    }
    await applyMigrations(database.url, prior);
    await work(database);
  } finally {
    await database.drop();
    await rm(prior, { recursive: true });
  }
}

/** Record outer transaction failures after rollback, not a transient lock waiter that can last 1 ms. */
function beginUpgrade(
  database: Fixture,
  folder?: string,
  retrySeconds?: number,
  requireIdle = false,
) {
  const failures: unknown[] = [];
  const advisoryMisses: "busy"[] = [];
  const done = Effect.runPromise(
    Effect.flatMap(Database, (db) => {
      const observed: Db = Object.create(db);
      observed.transaction = (work, config) =>
        db.transaction(work, config).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              if (result === "busy") advisoryMisses.push(result);
            }),
          ),
          Effect.tapError((error) =>
            Effect.sync(() => {
              failures.push(error);
            }),
          ),
        );
      return migratePostgres(observed, {
        admission: { close: Effect.void },
        folder,
        retrySeconds,
        requireIdle,
      });
    }).pipe(Effect.provide(databaseLayer(database.url, 1))),
  ).then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  return { failures, advisoryMisses, done };
}

async function firstLockFailure(upgrade: ReturnType<typeof beginUpgrade>, statement?: RegExp) {
  // Observe rollback, rather than trying to sample a lock wait that can last only 1 ms.
  await until(() => Promise.resolve(upgrade.failures.length > 0));
  const failure = upgrade.failures[0];
  expect(failure).toBeInstanceOf(EffectDrizzleQueryError);
  expect(isMigrationLockTimeout(failure)).toBe(true);
  if (statement) expect((failure as EffectDrizzleQueryError).query).toMatch(statement);
}

async function until(observe: () => Promise<boolean>, budget = 5000) {
  const deadline = performance.now() + budget;
  while (performance.now() < deadline) {
    if (await observe()) return;
    await Bun.sleep(5);
  }
  throw new Error("Did not observe the expected PostgreSQL migration boundary.");
}

async function seedOrganisation({ client }: Fixture) {
  const {
    rows: [org],
  } = await client.query<{ id: string }>(
    "INSERT INTO organisations (provider, external_id) VALUES ('dev', 'upgrade') RETURNING id",
  );
  const {
    rows: [owner],
  } = await client.query<{ id: string }>(
    "INSERT INTO users (organisation_id, subject, display_name, role) VALUES ($1, 'owner@example.com', 'Owner', 'admin') RETURNING id",
    [org!.id],
  );
  return { org: org!.id, owner: owner!.id };
}

async function seedOfficer(database: Fixture) {
  const { client } = database;
  const { org, owner } = await seedOrganisation(database);
  const {
    rows: [fleet],
  } = await client.query<{ id: string }>(
    "INSERT INTO fleets (organisation_id, slug, name) VALUES ($1, 'alpha', 'Alpha') RETURNING id",
    [org],
  );
  const id = crypto.randomUUID();
  const insertUser = () =>
    client.query(
      `INSERT INTO users (id, organisation_id, subject, display_name, agent_rank, agent_fleet,
      agent_fleet_id, agent_model, registered_by_id, agent_irc_nick)
    VALUES ($1, $2, $3, 'Example officer', 'captain', 'alpha', $4, 'example-model', $5, 'example-officer')`,
      [id, org, keyOnlySubject(id), fleet!.id, owner],
    );
  const insertKey = () =>
    client.query(
      `INSERT INTO agent_credentials (organisation_id, user_id, fingerprint, algorithm, certificate, public_key, scopes)
      VALUES ($1, $2, $3, 'EdDSA', 'fixture certificate', 'fixture key', '{api,irc}')`,
      [org, id, "a".repeat(64)],
    );
  return { org, id, insertUser, insertKey };
}

async function assertUpgraded(database: Fixture, upgrade: ReturnType<typeof beginUpgrade>) {
  expect(await upgrade.done).toEqual({ ok: true }); // A 40P01, or any migration error, fails this assertion.
  expect(upgrade.failures.every(isMigrationLockTimeout)).toBe(true);
  const journal = await database.client.query<{ name: string }>(
    "SELECT name FROM drizzle.__drizzle_migrations ORDER BY name",
  );
  expect(journal.rows.map(({ name }) => name)).toEqual(
    migrationLineage(postgresMigrationsFolder).active.map(({ name }) => name),
  );
  expect((await database.client.query("SELECT enabled FROM service_identity_switch")).rows).toEqual(
    [{ enabled: false }],
  );
}

test.skipIf(!testDatabase)(
  "service identity upgrade lets a fleet move ahead of foreign-key DDL",
  async () => {
    await upgradedFrom({ before: serviceAgents }, async (database) => {
      const { client } = database;
      const { org, id, insertUser, insertKey } = await seedOfficer(database);
      await insertUser();
      await insertKey();
      const {
        rows: [destination],
      } = await client.query<{ id: string }>(
        "INSERT INTO fleets (organisation_id, slug, name) VALUES ($1, 'beta', 'Beta') RETURNING id",
        [org],
      );
      await client.query("BEGIN");
      await client.query(
        "UPDATE users SET agent_fleet = 'beta', agent_fleet_id = $1 WHERE id = $2",
        [destination!.id, id],
      );
      const upgrade = beginUpgrade(database);
      try {
        await firstLockFailure(upgrade, /ALTER TABLE "service_agents".*REFERENCES "users"/u);
        await client.query("UPDATE agent_credentials SET revoked_at = now() WHERE user_id = $1", [
          id,
        ]);
        await client.query("COMMIT");
        await assertUpgraded(database, upgrade);
        expect(
          (
            await client.query(
              "SELECT revoked_at IS NOT NULL AS revoked FROM agent_credentials WHERE user_id = $1",
              [id],
            )
          ).rows,
        ).toEqual([{ revoked: true }]);
      } finally {
        await client.query("ROLLBACK");
        await upgrade.done;
      }
    });
  },
  20_000,
);

test.skipIf(!testDatabase)(
  "synthetic migration DDL sees a 1ms lock timeout in its own transaction",
  async () => {
    const database = await isolatedDatabase("migration_lock_timeout", false);
    const directory = await mkdtemp(join(tmpdir(), "subspace-ddl-lock-timeout-"));
    try {
      const fixture = join(directory, "20261221131043_fixture_lock_timeout");
      await mkdir(fixture);
      // Check the server setting inside the migration, independently of when
      // any competing transaction's deadlock timer happens to fire.
      await writeFile(
        join(fixture, "migration.sql"),
        `DO $fixture$
BEGIN
  IF current_setting('lock_timeout') IS DISTINCT FROM '1ms' THEN
    RAISE EXCEPTION 'fixture expected lock_timeout of 1ms, got %', current_setting('lock_timeout');
  END IF;
  CREATE TABLE fixture_lock_timeout (id integer);
END;
$fixture$;
`,
      );
      await applyMigrations(database.url, directory);
      expect(
        (await database.client.query("SELECT to_regclass('fixture_lock_timeout')::text AS name"))
          .rows,
      ).toEqual([{ name: "fixture_lock_timeout" }]);
    } finally {
      await database.drop();
      await rm(directory, { recursive: true });
    }
  },
  20_000,
);

test.skipIf(!testDatabase)(
  "an idle migration ignores a shadow journal helper and uses the original search path for DDL",
  async () => {
    const database = await isolatedDatabase("migration_search_path", false);
    const folder = await mkdtemp(join(tmpdir(), "subspace-journal-search-path-"));
    try {
      const before = join(folder, "20261221131043_fixture_before");
      const after = join(folder, "20261221131044_fixture_after");
      await mkdir(before);
      await writeFile(join(before, "migration.sql"), "CREATE TABLE fixture_before (id integer);");
      await applyMigrations(database.url, folder);
      const { client } = database;
      const {
        rows: [db],
      } = await client.query<{ name: string }>("SELECT current_database() AS name");
      expect(db!.name).toMatch(/^[a-z0-9_]+$/u);
      await client.query(`CREATE SCHEMA idle_fixture;
        CREATE DOMAIN idle_fixture.text AS pg_catalog.text CHECK (false);
        CREATE FUNCTION idle_fixture.to_regclass(pg_catalog.text) RETURNS pg_catalog.regclass
          LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture journal lookup resolved the shadow function'; END; $$;
        ALTER DATABASE "${db!.name}" SET search_path = idle_fixture, public, pg_catalog;`);
      await mkdir(after);
      await writeFile(
        join(after, "migration.sql"),
        `DO $fixture$
        BEGIN
          IF pg_catalog.current_setting('search_path') <> 'idle_fixture, public, pg_catalog' THEN
            RAISE EXCEPTION 'fixture DDL did not use the original search_path';
          END IF;
          CREATE TABLE fixture_after (id integer);
        END;
        $fixture$;`,
      );
      await client.end();
      const upgrade = beginUpgrade(database, folder, undefined, true);
      expect(await upgrade.done).toEqual({ ok: true });
      const verify = new pg.Client({ connectionString: database.url });
      await verify.connect();
      try {
        expect(
          (await verify.query("SELECT count(*)::int AS applied FROM drizzle.__drizzle_migrations"))
            .rows,
        ).toEqual([{ applied: 2 }]);
        expect((await verify.query("SELECT id FROM idle_fixture.fixture_after")).rows).toEqual([]);
      } finally {
        await verify.end();
      }
    } finally {
      await database.drop();
      await rm(folder, { recursive: true });
    }
  },
  20_000,
);

test.skipIf(!testDatabase)(
  "a low deadlock-timeout enrolment requests its second lock during a migration attempt",
  async () => {
    await upgradedFrom({ before: serviceAgents }, async (database) => {
      const { client } = database;
      const { id, insertUser, insertKey } = await seedOfficer(database);
      const directory = await mkdtemp(join(tmpdir(), "subspace-ddl-boundary-"));
      const observer = new pg.Client({ connectionString: database.url });
      const {
        rows: [writer],
      } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      let upgrade: ReturnType<typeof beginUpgrade> | undefined;
      try {
        const fixture = join(directory, "20261221131043_fixture_boundary");
        await mkdir(fixture);
        await writeFile(
          join(fixture, "migration.sql"),
          `
SET LOCAL deadlock_timeout = '1s';--> statement-breakpoint
LOCK TABLE "users" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
SELECT pg_sleep(1);--> statement-breakpoint
ALTER TABLE "agent_credentials" ADD COLUMN "fixture_marker" boolean;
`,
        );
        await observer.connect();
        await client.query("BEGIN");
        await client.query("SET LOCAL deadlock_timeout = '10ms'");
        await client.query("SET LOCAL statement_timeout = '4s'");
        await client.query("SELECT id FROM agent_credentials WHERE user_id = $1", [id]);
        upgrade = beginUpgrade(database, directory);
        // The real fixture DDL has locked users; wait for its scheduling gap, then request the
        // second lock on the writer and prove it queued before the migration reaches credentials.
        let migrator: number | undefined;
        await until(async () => {
          const { rows } = await observer.query<{ pid: number }>(
            "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'PgSleep'",
          );
          migrator = rows[0]?.pid;
          return migrator !== undefined;
        });
        const requested = insertUser().then(
          () => ({ ok: true }),
          (error: unknown) => ({ ok: false, error }),
        );
        await until(
          async () =>
            (
              await observer.query<{ queued: boolean }>(
                "SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS queued",
                [migrator, writer!.pid],
              )
            ).rows[0]!.queued,
        );
        await firstLockFailure(upgrade, /ALTER TABLE "agent_credentials"/u);
        expect(await requested).toEqual({ ok: true });
        await insertKey();
        await client.query("COMMIT");
        expect(await upgrade.done).toEqual({ ok: true });
        expect(upgrade.failures.every(isMigrationLockTimeout)).toBe(true);
        expect(
          (
            await client.query(
              "SELECT scopes, fixture_marker FROM agent_credentials WHERE user_id = $1",
              [id],
            )
          ).rows,
        ).toEqual([{ scopes: ["api", "irc"], fixture_marker: null }]);
      } finally {
        await client.query("ROLLBACK");
        await upgrade?.done;
        await observer.end();
        await rm(directory, { recursive: true });
      }
    });
  },
  20_000,
);

test.skipIf(!testDatabase)(
  "migration waits out a vacuum-style lock held for longer than six seconds",
  async () => {
    await upgradedFrom({ before: "20261218104857_custom_answer" }, async (database) => {
      const { client } = database;
      await client.query("BEGIN");
      await client.query('LOCK TABLE "project_decisions" IN SHARE UPDATE EXCLUSIVE MODE');
      const upgrade = beginUpgrade(database, undefined, 20);
      try {
        await firstLockFailure(upgrade, /ALTER TABLE "project_decisions"/u);
        await Bun.sleep(7500);
        await client.query("COMMIT");
        await assertUpgraded(database, upgrade);
      } finally {
        await client.query("ROLLBACK");
        await upgrade.done;
      }
    });
  },
  35_000,
);

// Requires a disposable server started with autovacuum_naptime=1s and
// deadlock_timeout=100ms, log_line_prefix='%p ' and lc_messages=C.
test.skipIf(!testDatabase || process.env.TEST_MIGRATION_AUTOVACUUM !== "1")(
  "startup gives PostgreSQL time to make a blocking autovacuum yield",
  async () => {
    const log = process.env.TEST_MIGRATION_AUTOVACUUM_LOG;
    if (!log) throw new Error("Set TEST_MIGRATION_AUTOVACUUM_LOG to the disposable server log.");
    let offset = (await stat(log)).size;
    const database = await isolatedDatabase("migration_vacuum", false);
    const folder = await mkdtemp(join(tmpdir(), "subspace-vacuum-migration-"));
    const observer = new pg.Client({ connectionString: testDatabase });
    try {
      await observer.connect();
      const { client } = database;
      await client.query(`
        CREATE TABLE agent_credentials (body text, scopes text[] DEFAULT ARRAY['api'],
          CONSTRAINT agent_credentials_scopes CHECK (cardinality(scopes) = 1)) WITH (
          autovacuum_vacuum_threshold = 0, autovacuum_vacuum_scale_factor = 0,
          autovacuum_vacuum_insert_threshold = -1, autovacuum_analyze_threshold = 1000000000,
          autovacuum_vacuum_cost_delay = 20, autovacuum_vacuum_cost_limit = 1
        );
        INSERT INTO agent_credentials (body) SELECT repeat('x', 1000) FROM generate_series(1, 20000);
        UPDATE agent_credentials SET body = repeat('y', 1000);
      `);
      const {
        rows: [target],
      } = await client.query<{ oid: number; name: string; relation: number }>(`
        SELECT oid, datname AS name, 'agent_credentials'::regclass::oid AS relation
        FROM pg_catalog.pg_database WHERE datname = current_database()
      `);
      const scope = "20261221141231_service_credential_scope";
      await symlink(join(postgresMigrationsFolder, scope), join(folder, scope));
      await client.end();
      let worker: number | undefined;
      await until(async () => {
        const { rows } = await observer.query<{ pid: number }>(
          `
        SELECT a.pid FROM pg_catalog.pg_stat_activity AS a
        JOIN pg_catalog.pg_locks AS l USING (pid)
        WHERE a.datid = $1 AND a.backend_type = 'autovacuum worker'
          AND l.database = $1 AND l.relation = $2 AND l.mode = 'ShareUpdateExclusiveLock' AND l.granted
      `,
          [target!.oid, target!.relation],
        );
        worker = rows[0]?.pid;
        return worker !== undefined;
      }, 15_000);

      const upgrade = beginUpgrade(database, folder, 4);
      try {
        await firstLockFailure(upgrade, /ALTER TABLE "agent_credentials"/u);
        expect(await upgrade.done).toEqual({ ok: true });
        const serverLog = await open(log);
        try {
          const bytes = Buffer.alloc(64 * 1024);
          let partial = "";
          let cancelled = false;
          await until(async () => {
            const { bytesRead } = await serverLog.read(bytes, 0, bytes.length, offset);
            offset += bytesRead;
            const lines = (partial + bytes.toString("utf8", 0, bytesRead)).split("\n");
            partial = lines.pop() ?? "";
            for (const line of lines) {
              if (line.startsWith(`${worker} ERROR:`))
                cancelled = line.includes("canceling autovacuum task");
              if (
                cancelled &&
                line.startsWith(`${worker} CONTEXT:`) &&
                (line.includes('"public.agent_credentials"') ||
                  line.includes(`"${target!.name}.public.agent_credentials"`))
              )
                return true;
            }
            return false;
          });
        } finally {
          await serverLog.close();
        }
        const verify = new pg.Client({ connectionString: database.url });
        await verify.connect();
        try {
          expect(
            (
              await verify.query(
                "INSERT INTO agent_credentials(scopes) VALUES (ARRAY['api','irc']) RETURNING cardinality(scopes) AS allowed",
              )
            ).rows,
          ).toEqual([{ allowed: 2 }]);
        } finally {
          await verify.end();
        }
      } finally {
        await upgrade.done;
      }
    } finally {
      await observer.end();
      await database.drop();
      await rm(folder, { recursive: true });
    }
  },
  25_000,
);

async function seedProject(database: Fixture) {
  const { client } = database;
  const { org, owner } = await seedOrganisation(database);
  const project = crypto.randomUUID();
  const state = crypto.randomUUID();
  await client.query(
    `INSERT INTO projects (id, organisation_id, key, name, lead_id, created_by_user_id, default_state_id)
    VALUES ($1, $2, 'UPD', 'Upgrade project', $3, $3, $4)`,
    [project, org, owner, state],
  );
  return { org, owner, project, state };
}

test.skipIf(!testDatabase).each([
  {
    label: "the 13 December production revision",
    start: { revision: production },
    activity: false,
  },
  {
    label: "before custom answers",
    start: { before: "20261218104857_custom_answer" },
    activity: false,
  },
  {
    label: "before the activity index",
    start: { before: "20261218234208_issue_activity_head_index" },
    activity: true,
  },
])(
  "direct upgrade from $label yields to a project writer",
  async ({ start, activity }) => {
    await upgradedFrom(start, async (database) => {
      const { client } = database;
      const { org, owner, project, state } = await seedProject(database);
      const issue = crypto.randomUUID();
      if (activity) {
        await client.query(
          `INSERT INTO workflow_states (id, organisation_id, project_id, name, type, position)
        VALUES ($1, $2, $3, 'Open', 'unstarted', 1)`,
          [state, org, project],
        );
        await client.query(
          `INSERT INTO issues (id, organisation_id, project_id, state_id, created_by_id, identifier, number, title, summary)
        VALUES ($1, $2, $3, $4, $5, 'UPD-1', 1, 'Example', 'Example')`,
          [issue, org, project, state, owner],
        );
      }
      await client.query("BEGIN");
      if (activity) {
        await client.query(
          `INSERT INTO issue_activity (organisation_id, issue_id, actor_id, kind, data)
        VALUES ($1, $2, $3, 'issue.moved', '{}')`,
          [org, issue, owner],
        );
      } else {
        await client.query("SELECT id FROM project_decisions WHERE project_id = $1", [project]);
      }
      const upgrade = beginUpgrade(database);
      try {
        // In a mutated build with an unbounded DDL wait, fail before requesting the writer's
        // second lock. The original, unchanged migrator must already have yielded here.
        await firstLockFailure(
          upgrade,
          activity ? /CREATE INDEX.*issue_activity_head_idx/iu : /ALTER TABLE.*project_decisions/iu,
        );
        await client.query("UPDATE projects SET next_issue_number = 2 WHERE id = $1", [project]);
        await client.query("COMMIT");
        await assertUpgraded(database, upgrade);
        expect(
          (await client.query("SELECT next_issue_number FROM projects WHERE id = $1", [project]))
            .rows,
        ).toEqual([{ next_issue_number: 2 }]);
      } finally {
        await client.query("ROLLBACK");
        await upgrade.done;
      }
    });
  },
  20_000,
);

test.skipIf(!testDatabase)(
  "the migration CLI reports exhaustion without changing the existing database",
  async () => {
    await upgradedFrom({ before: serviceAgents }, async (database) => {
      const { client } = database;
      const { id, insertUser, insertKey } = await seedOfficer(database);
      const {
        rows: [holder],
      } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await client.query("BEGIN");
      await client.query("SELECT id FROM agent_credentials WHERE user_id = $1", [id]);
      await client.query("SELECT 'fixture blocker query text is private'");
      const process = Bun.spawn(["bun", "scripts/migrate.ts"], {
        cwd: apiRoot,
        env: {
          PATH: globalThis.process.env.PATH,
          DATABASE_URL: database.url,
          SUBSPACE_MIGRATION_LOCK_RETRY_SECONDS: "1",
        },
        stderr: "pipe",
        signal: AbortSignal.timeout(15_000),
      });
      try {
        const [code, stderr] = await Promise.all([
          process.exited,
          new Response(process.stderr).text(),
        ]);
        expect(code).toBe(4);
        expect(stderr).toContain("Let active writers, readers, backups or vacuum finish");
        const reported = stderr
          .split("\n")
          .filter((line) => line.startsWith("Possible migration lock blocker: "))
          .map((line) => JSON.parse(line.slice("Possible migration lock blocker: ".length)))
          .find((row) => row.pid === holder!.pid);
        expect(reported).toMatchObject({
          pid: holder!.pid,
          client_addr: expect.any(String),
          backend_start: expect.any(String),
        });
        expect(Object.keys(reported).sort()).toEqual(["backend_start", "client_addr", "pid"]);
        expect(stderr).not.toContain("agent_credentials");
        expect(stderr).not.toContain("fixture blocker query text is private");
        expect(
          (await client.query("SELECT to_regclass('service_identity_switch') AS name")).rows,
        ).toEqual([{ name: null }]);
        await insertUser();
        await insertKey();
        await client.query("COMMIT");
        expect(
          (await client.query("SELECT user_id FROM agent_credentials WHERE user_id = $1", [id]))
            .rows,
        ).toEqual([{ user_id: id }]);
      } finally {
        await client.query("ROLLBACK");
        await process.exited;
      }
    });
  },
  20_000,
);

test.skipIf(!testDatabase)(
  "the external migration refuses a client even when it holds the migration advisory lock",
  async () => {
    await upgradedFrom({ before: serviceAgents }, async (database) => {
      const { client } = database;
      await client.query("SET application_name = 'fixture older API'");
      await client.query("SELECT pg_advisory_lock(hashtext('subspace-api-migrations'))");
      await client.query("SELECT 'fixture client query text is private'");
      const process = Bun.spawn(["bun", "scripts/migrate.ts", "--require-idle"], {
        cwd: apiRoot,
        env: { PATH: globalThis.process.env.PATH, DATABASE_URL: database.url },
        stderr: "pipe",
        signal: AbortSignal.timeout(10_000),
      });
      const [code, stderr] = await Promise.all([
        process.exited,
        new Response(process.stderr).text(),
      ]);
      expect(code).toBe(6);
      expect(stderr).toContain("No schema migration was run");
      const prefix = "PostgreSQL client session: ";
      const session = JSON.parse(
        stderr
          .split("\n")
          .find((row) => row.startsWith(prefix))
          ?.slice(prefix.length) ?? "null",
      );
      expect(session).toMatchObject({
        pid: expect.any(Number),
        client_addr: expect.any(String),
        backend_start: expect.any(String),
      });
      expect(Object.keys(session).sort()).toEqual(["backend_start", "client_addr", "pid"]);
      expect(stderr).not.toContain("fixture older API");
      expect(stderr).not.toContain("fixture client query text is private");
      expect(
        (await client.query("SELECT to_regclass('service_identity_switch') AS name")).rows,
      ).toEqual([{ name: null }]);
    });
  },
  20_000,
);

test.skipIf(!testDatabase)(
  "startup retries after an observed advisory-lock miss and migrates when the holder releases",
  async () => {
    await upgradedFrom({ before: serviceAgents }, async (database) => {
      const lock = "pg_catalog.hashtext('subspace-api-migrations')";
      await database.client.query(`SELECT pg_catalog.pg_advisory_lock(${lock})`);
      const upgrade = beginUpgrade(database, undefined, 4);
      try {
        await until(async () => upgrade.advisoryMisses.length > 0);
      } finally {
        await database.client.query(`SELECT pg_catalog.pg_advisory_unlock(${lock})`);
        await upgrade.done;
      }
      await assertUpgraded(database, upgrade);
    });
  },
  20_000,
);

test.skipIf(!testDatabase)(
  "startup exhausts the retry budget while an advisory lock is still held",
  async () => {
    await upgradedFrom({ before: serviceAgents }, async (database) => {
      const { client } = database;
      await client.query("SELECT pg_advisory_lock(hashtext('subspace-api-migrations'))");
      const migrate = Bun.spawn(["bun", "scripts/migrate.ts"], {
        cwd: apiRoot,
        env: {
          PATH: process.env.PATH,
          DATABASE_URL: database.url,
          SUBSPACE_MIGRATION_LOCK_RETRY_SECONDS: "1",
        },
        stderr: "pipe",
        signal: AbortSignal.timeout(5000),
      });
      const [code, stderr] = await Promise.all([
        migrate.exited,
        new Response(migrate.stderr).text(),
      ]);
      expect(code).toBe(4);
      expect(stderr).toContain("before the retry budget expired");
      expect(
        (await client.query("SELECT to_regclass('service_identity_switch') AS name")).rows,
      ).toEqual([{ name: null }]);
    });
  },
  20_000,
);

test.skipIf(!testDatabase).each(["another role's session", "an idle database"] as const)(
  "external migration as a limited database owner with %s",
  async (scenario) => {
    const database = await isolatedDatabase("service_idle", false);
    const { client } = database;
    const role = `owner_${crypto.randomUUID().replaceAll("-", "")}`;
    const password = crypto.randomUUID();
    const roles = new pg.Client({ connectionString: testDatabase });
    await roles.connect();
    try {
      const {
        rows: [db],
      } = await client.query<{ name: string }>("SELECT current_database() AS name");
      expect(db!.name).toMatch(/^[a-z0-9_]+$/u); // Name generated by isolatedDatabase.
      await roles.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER PASSWORD '${password}'`);
      await roles.query(`ALTER DATABASE "${db!.name}" OWNER TO "${role}"`);
      const ownerUrl = new URL(database.url);
      ownerUrl.username = role;
      ownerUrl.password = password;

      const blocked = scenario === "another role's session";
      if (blocked) {
        // A genuine other-role connection remains visible in pg_catalog even
        // when an empty view wins unqualified name resolution.
        await client.query("CREATE SCHEMA idle_fixture");
        await client.query(`CREATE VIEW idle_fixture.pg_stat_activity AS
          SELECT pid, backend_type, client_addr, backend_start, usesysid, datname
          FROM pg_catalog.pg_stat_activity WHERE false`);
        const {
          rows: [other],
        } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        await client.query(`CREATE FUNCTION idle_fixture.current_database() RETURNS name
          LANGUAGE sql AS $$ SELECT 'fixture_unrelated_database'::name $$`);
        await client.query(`CREATE FUNCTION idle_fixture.pg_backend_pid() RETURNS integer
          LANGUAGE sql AS $$ SELECT ${other!.pid} $$`);
        await client.query(`GRANT USAGE ON SCHEMA idle_fixture TO "${role}"`);
        await client.query(`GRANT SELECT ON idle_fixture.pg_stat_activity TO "${role}"`);
        await client.query(
          `ALTER ROLE "${role}" IN DATABASE "${db!.name}" SET search_path = public, idle_fixture, pg_catalog`,
        );
      }

      const owner = new pg.Client({ connectionString: ownerUrl.href });
      await owner.connect();
      try {
        expect(
          (
            await owner.query(`SELECT rolsuper, pg_has_role(current_user, 'pg_read_all_stats', 'USAGE') AS reads_all
          FROM pg_roles WHERE rolname = current_user`)
          ).rows,
        ).toEqual([{ rolsuper: false, reads_all: false }]);
        if (blocked) {
          expect((await owner.query("SELECT pid FROM pg_stat_activity")).rows).toEqual([]);
          const other = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
          expect(
            (await owner.query("SELECT current_database() AS name, pg_backend_pid() AS pid")).rows,
          ).toEqual([{ name: "fixture_unrelated_database", pid: other.rows[0]!.pid }]);
          expect(
            (
              await owner.query(
                "SELECT backend_type, usesysid FROM pg_catalog.pg_stat_activity WHERE pid = $1",
                [other.rows[0]!.pid],
              )
            ).rows,
          ).toEqual([{ backend_type: null, usesysid: expect.any(Number) }]);
        }
      } finally {
        await owner.end();
      }
      // Only the refusal case leaves the other role's live connection in the target database.
      if (!blocked) await client.end();

      const process = Bun.spawn(["bun", "scripts/migrate.ts", "--require-idle"], {
        cwd: apiRoot,
        env: { PATH: globalThis.process.env.PATH, DATABASE_URL: ownerUrl.href },
        stderr: "pipe",
        signal: AbortSignal.timeout(15_000),
      });
      const [code, stderr] = await Promise.all([
        process.exited,
        new Response(process.stderr).text(),
      ]);
      if (blocked) {
        expect(code).toBe(6);
        expect(stderr).toContain("PostgreSQL client session:");
        expect(
          (await client.query("SELECT to_regclass('service_identity_switch') AS name")).rows,
        ).toEqual([{ name: null }]);
      } else {
        expect([code, stderr]).toEqual([0, ""]);
        const observer = new pg.Client({ connectionString: database.url });
        await observer.connect();
        try {
          const journal = await observer.query<{ name: string }>(
            "SELECT name FROM drizzle.__drizzle_migrations ORDER BY name",
          );
          expect(journal.rows.map(({ name }) => name)).toEqual(
            migrationLineage(postgresMigrationsFolder).active.map(({ name }) => name),
          );
        } finally {
          await observer.end();
        }
      }
    } finally {
      await database.drop();
      await roles.query(`DROP ROLE IF EXISTS "${role}"`);
      await roles.end();
    }
  },
  25_000,
);
