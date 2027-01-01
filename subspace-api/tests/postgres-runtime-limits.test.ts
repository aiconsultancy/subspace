import { PgClient } from "@effect/sql-pg";
import { Database as SqliteConnection } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { sql } from "drizzle-orm";
import { Effect, Queue } from "effect";
import { agentHeader } from "../src/agent-listener";
import { postgresRuntimeTimeouts } from "../src/api";
import { Database, databaseLayer } from "../src/db";
import { runCommand } from "../src/db/command";
import { onBackend } from "../src/db/selected";
import { purgeAgentTokenIds } from "../src/agent-keys";
import { mintEnrolmentToken } from "../src/enrolment";
import { handleDb } from "../src/middleware";
import { purgeChannelHistory } from "../src/stores/channel-status";
import { entraTenant, freePort, isolatedDatabase, startApi, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

// Each PostgreSQL test creates and migrates a database, which a busy machine does slowly.
setDefaultTimeout(60_000);

test.skipIf(!testDatabase)(
  "the HTTP server pool applies its limits and returns 503 on lock timeout",
  async () => {
    const { url, client, drop } = await isolatedDatabase("http_limits");
    let api: Awaited<ReturnType<typeof startApi>> | undefined;
    try {
      const database = new URL(url).pathname.slice(1);
      await client.query(`alter database "${database}" set lock_timeout = '250ms'`);
      await client.query(`
      create table observed_limits (statement text, idle text);
      create function observe_limits() returns trigger language plpgsql as $$
      begin
        insert into observed_limits values (
          current_setting('statement_timeout'), current_setting('idle_in_transaction_session_timeout')
        );
        return null;
      end;
      $$;
      create trigger membership_budget before insert on users
        for each statement execute function observe_limits();
    `);
      const tenant = await entraTenant();
      const agentPort = freePort();
      const server = await startApi(
        url,
        {
          ...tenant.env,
          AGENT_PORT: String(agentPort),
          AGENT_ORGANISATION: `entra:${tenant.tenant}`,
        },
        tenant.fetchRemote,
      );
      api = server;
      const token = await tenant.sign(crypto.randomUUID());
      expect((await server.call("/api/v1/me", token)).status).toBe(200);
      const { rows } = await client.query("select distinct * from observed_limits");
      expect(rows).toEqual([{ statement: "30s", idle: "1min" }]);

      const enrolment = mintEnrolmentToken(crypto.randomUUID());
      for (const [table, request, unlockedStatus] of [
        ["users", () => server.call("/api/v1/me", token), 200],
        ["projects", () => server.call("/api/v1/projects", token), 200],
        [
          "enrolment_tokens",
          () => server.call("/api/v1/agents/enrol", enrolment.token, "POST", {}),
          401,
        ],
        [
          "users",
          () =>
            fetch(`http://127.0.0.1:${agentPort}/api/v1/me`, {
              headers: { [agentHeader]: "example-agent" },
              signal: AbortSignal.timeout(10_000),
            }),
          401,
        ],
      ] as const) {
        await client.query("begin");
        try {
          await client.query(`lock table ${table} in access exclusive mode`);
          const response = await request();
          expect(response.status).toBe(503);
          expect(await response.json()).toMatchObject({
            status: 503,
            detail: "The database operation timed out. Please retry.",
          });
        } finally {
          await client.query("rollback");
        }
        expect((await request()).status).toBe(unlockedStatus);
      }
    } finally {
      await api?.close();
      await drop();
    }
  },
);

test.skipIf(!testDatabase)(
  "PostgreSQL bounds runtime work and recovers the pool after a timeout",
  async () => {
    const { url, client, drop } = await isolatedDatabase("runtime_limits", false);
    try {
      await client.query("select pg_advisory_lock(1)");
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* Database;
          const [limits] = yield* db.execute(
            sql`select current_setting('statement_timeout') as statement,
            current_setting('lock_timeout') as lock,
            current_setting('idle_in_transaction_session_timeout') as idle,
            pg_backend_pid() as pid`,
            "objects",
          );
          expect(limits).toMatchObject({ statement: "30s", lock: "0", idle: "1min" });

          const statement = db.transaction((tx) =>
            Effect.andThen(
              tx.execute(sql`set local statement_timeout = '1ms'`),
              tx.execute(sql`select pg_sleep(60)`),
            ),
          );
          const lock = (shorterLockLimit: boolean) =>
            db.transaction((tx) =>
              Effect.andThen(
                tx.execute(
                  shorterLockLimit
                    ? sql`set local lock_timeout = '1ms'`
                    : sql`set local statement_timeout = '1ms'`,
                ),
                tx.execute(sql`select pg_advisory_xact_lock(1)`),
              ),
            );
          for (const operation of [statement, lock(false), lock(true)]) {
            expect(yield* Effect.flip(handleDb(operation))).toMatchObject({
              status: 503,
              detail: "The database operation timed out. Please retry.",
            });
            const [next] = yield* db.execute(sql`select pg_backend_pid() as pid`, "objects");
            expect(next?.pid).toBe(limits?.pid);
          }

          // Wait for PostgreSQL to expire the idle transaction before trying to reuse it.
          const idle = db.transaction((tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local idle_in_transaction_session_timeout = '1ms'`);
              while (
                yield* Effect.promise(async () => {
                  const { rowCount } = await client.query(
                    "select 1 from pg_stat_activity where pid = $1",
                    [limits?.pid],
                  );
                  return rowCount !== 0;
                })
              ) {
                yield* Effect.sleep("10 millis");
              }
              return yield* tx.execute(sql`select 1`);
            }),
          );
          expect(yield* Effect.flip(handleDb(idle))).toMatchObject({ status: 503 });
          const [replacement] = yield* db.execute(sql`select pg_backend_pid() as pid`, "objects");
          expect(replacement?.pid).not.toBe(limits?.pid);
        }).pipe(
          Effect.provide(databaseLayer(url, 1, undefined, postgresRuntimeTimeouts)),
          Effect.timeout("10 seconds"),
        ),
      );
    } finally {
      await drop();
    }
  },
);

test.skipIf(!testDatabase)(
  "the bounded PostgreSQL pool can keep a LISTEN session open",
  async () => {
    const { url, drop } = await isolatedDatabase("runtime_listen", false);
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const pg = yield* PgClient.PgClient;
          const queue = yield* pg.listen("fixture_updates");
          yield* pg.notify("fixture_updates", "changed");
          expect((yield* Queue.take(queue)).payload).toBe("changed");
        }).pipe(
          Effect.scoped,
          Effect.provide(databaseLayer(url, 2, undefined, postgresRuntimeTimeouts)),
          Effect.timeout("10 seconds"),
        ),
      );
    } finally {
      await drop();
    }
  },
);

test.skipIf(!testDatabase)("PostgreSQL host commands have no API timeouts", async () => {
  const { url, drop } = await isolatedDatabase("command_limits", false);
  try {
    const [limits] = await runCommand(
      onBackend({
        postgres: (db) =>
          db.execute(
            sql`
          select current_setting('statement_timeout') as statement,
            current_setting('lock_timeout') as lock,
            current_setting('idle_in_transaction_session_timeout') as idle
        `,
            "objects",
          ),
        sqlite: () => Effect.die("Expected PostgreSQL"),
      }),
      { backend: "postgres", url },
    );
    expect(limits).toEqual({ statement: "0", lock: "0", idle: "0" });
  } finally {
    await drop();
  }
});

test.skipIf(!testDatabase)(
  "both PostgreSQL cleanups use a local ten-minute statement budget",
  async () => {
    const { url, client, drop } = await isolatedDatabase("cleanup_limits");
    try {
      await client.query(`
      create function require_cleanup_budget() returns trigger language plpgsql as $$
      begin
        if current_setting('statement_timeout') <> '10min' then
          raise exception 'expected ten minutes for %', TG_TABLE_NAME;
        end if;
        return null;
      end;
      $$;
      create trigger retention_budget before update on channel_statuses
        for each statement execute function require_cleanup_budget();
      create trigger token_budget before delete on agent_token_ids
        for each statement execute function require_cleanup_budget();
    `);
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* purgeChannelHistory;
          yield* purgeAgentTokenIds;
          const db = yield* Database;
          const [settings] = yield* db.execute(sql`show statement_timeout`, "objects");
          expect(settings).toEqual({ statement_timeout: "30s" });
        }).pipe(Effect.provide(databaseLayer(url, 1, undefined, postgresRuntimeTimeouts))),
      );
    } finally {
      await drop();
    }
  },
);

test("SQLite maps a blocked writer to a retryable database problem", () =>
  withSqlite((db, path) =>
    Effect.gen(function* () {
      yield* db.run(sql`pragma busy_timeout = 0`);
      using holder = new SqliteConnection(path);
      holder.run("begin immediate");
      const write = db.run(sql`update organisations set external_id = external_id`);
      expect(yield* Effect.flip(handleDb(write))).toMatchObject({ status: 503 });
      holder.run("rollback");
      yield* handleDb(write);
    }),
  ));
