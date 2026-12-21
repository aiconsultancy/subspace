import { expect, test } from "bun:test";
import { sql, type SQLWrapper } from "drizzle-orm";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { PgDialect } from "drizzle-orm/pg-core";
import { Effect } from "effect";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  afterUsersLock?: (db: Db) => Effect.Effect<void, unknown>,
) {
  const failures: unknown[] = [];
  const done = Effect.runPromise(
    Effect.flatMap(Database, (db) => {
      const observed: Db = Object.create(db);
      observed.transaction = (work, config) =>
        db
          .transaction((tx) => {
            if (!afterUsersLock) return work(tx);
            const instrumented: typeof tx = Object.create(tx);
            const dialect = new PgDialect();
            // Rendezvous after a real lock, before the next request. The migration and writer are
            // still in their original transactions on two real connections; no lock is mocked.
            instrumented.execute = ((
              query: SQLWrapper | string,
              mode?: "objects" | "arrays" | "raw",
            ) => {
              const command =
                typeof query === "string" ? query : dialect.sqlToQuery(query.getSQL()).sql;
              const result: Effect.Effect<unknown, unknown> =
                mode === "objects"
                  ? tx.execute(query, mode)
                  : mode === "arrays"
                    ? tx.execute(query, mode)
                    : tx.execute(query);
              return command === 'LOCK TABLE "users" IN SHARE ROW EXCLUSIVE MODE NOWAIT'
                ? result.pipe(Effect.tap(() => afterUsersLock(tx)))
                : result;
            }) as typeof tx.execute;
            return Effect.andThen(
              tx.execute(sql`SET LOCAL deadlock_timeout = '1s'`).pipe(Effect.orDie),
              work(instrumented),
            );
          }, config)
          .pipe(
            Effect.tapError((error) =>
              Effect.sync(() => {
                failures.push(error);
              }),
            ),
          );
      return migratePostgres(observed);
    }).pipe(Effect.provide(databaseLayer(database.url, 1))),
  ).then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  return { failures, done };
}

async function firstLockFailure(upgrade: ReturnType<typeof beginUpgrade>, statement?: RegExp) {
  // An attempt is observable after it has yielded, regardless of scheduling. The production
  // retry budget is six seconds; normally this returns after its first failed attempt.
  const deadline = performance.now() + 4000;
  while (!upgrade.failures.length && performance.now() < deadline) await Bun.sleep(10);
  const failure = upgrade.failures[0];
  expect(failure).toBeInstanceOf(EffectDrizzleQueryError);
  expect(isMigrationLockTimeout(failure)).toBe(true);
  if (statement) expect((failure as EffectDrizzleQueryError).query).toMatch(statement);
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
  "service identity upgrade lets a fleet move ahead of NOWAIT preflight",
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
        await firstLockFailure(upgrade, /LOCK TABLE "users".*NOWAIT/u);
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
  "a low deadlock-timeout enrolment requests its second lock during a migration attempt",
  async () => {
    await upgradedFrom({ before: serviceAgents }, async (database) => {
      const { client } = database;
      const { id, insertUser, insertKey } = await seedOfficer(database);
      const {
        rows: [writer],
      } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await client.query("BEGIN");
      await client.query("SET LOCAL deadlock_timeout = '10ms'");
      await client.query("SET LOCAL statement_timeout = '3s'");
      await client.query("SELECT id FROM agent_credentials WHERE user_id = $1", [id]);
      const next = Promise.withResolvers<void>();
      const requested = next.promise.then(insertUser).then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      let midAttempt = false;
      const upgrade = beginUpgrade(database, (tx) =>
        Effect.gen(function* () {
          if (midAttempt) return;
          const [settings] = yield* tx.execute<{ timer_ms: number }>(
            sql`
        SELECT (EXTRACT(EPOCH FROM current_setting('deadlock_timeout')::interval) * 1000)::int AS timer_ms
      `,
            "objects",
          );
          expect(settings!.timer_ms).toBeGreaterThan(10);
          next.resolve();
          for (let poll = 0; poll < 200; poll++) {
            const [row] = yield* tx.execute<{ waiting: boolean }>(
              sql`
          SELECT pg_backend_pid() = ANY(pg_blocking_pids(${writer!.pid}::int)) AS waiting
        `,
              "objects",
            );
            if (row?.waiting) {
              midAttempt = true;
              return;
            }
            yield* Effect.sleep("5 millis");
          }
          throw new Error(
            "The writer did not request its second lock during the migration attempt.",
          );
        }),
      );
      try {
        await firstLockFailure(upgrade, /LOCK TABLE "agent_credentials".*NOWAIT/u);
        expect(midAttempt).toBe(true);
        expect(await requested).toEqual({ ok: true });
        await insertKey();
        await client.query("COMMIT");
        await assertUpgraded(database, upgrade);
        expect(
          (await client.query("SELECT scopes FROM agent_credentials WHERE user_id = $1", [id]))
            .rows,
        ).toEqual([{ scopes: ["api", "irc"] }]);
      } finally {
        next.reject(new Error("Upgrade test ended"));
        await client.query("ROLLBACK");
        await requested;
        await upgrade.done;
      }
    });
  },
  20_000,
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
      await client.query("BEGIN");
      await client.query("SELECT id FROM agent_credentials WHERE user_id = $1", [id]);
      const process = Bun.spawn(["bun", "scripts/migrate.ts"], {
        cwd: apiRoot,
        env: { PATH: globalThis.process.env.PATH, DATABASE_URL: database.url },
        stderr: "pipe",
        signal: AbortSignal.timeout(15_000),
      });
      try {
        const [code, stderr] = await Promise.all([
          process.exited,
          new Response(process.stderr).text(),
        ]);
        expect(code).toBe(1);
        expect(stderr.trim()).toBe(
          "Could not acquire PostgreSQL migration locks after bounded retries. Let active writes finish and retry the upgrade.",
        );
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
