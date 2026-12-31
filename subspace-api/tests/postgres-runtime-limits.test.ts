import { PgClient } from "@effect/sql-pg";
import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { Effect, Queue } from "effect";
import { Database, databaseLayer } from "../src/db";
import { handleDb } from "../src/middleware";
import { isolatedDatabase, testDatabase } from "./entra-stack";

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
          expect(limits).toMatchObject({ statement: "30s", lock: "5s", idle: "1min" });

          const statement = db.transaction((tx) =>
            Effect.andThen(
              tx.execute(sql`set local statement_timeout = '1ms'`),
              tx.execute(sql`select pg_sleep(60)`),
            ),
          );
          const lock = db.transaction((tx) =>
            Effect.andThen(
              tx.execute(sql`set local lock_timeout = '1ms'`),
              tx.execute(sql`select pg_advisory_xact_lock(1)`),
            ),
          );
          for (const operation of [statement, lock]) {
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
        }).pipe(Effect.provide(databaseLayer(url, 1)), Effect.timeout("10 seconds")),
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
        }).pipe(Effect.scoped, Effect.provide(databaseLayer(url, 2)), Effect.timeout("10 seconds")),
      );
    } finally {
      await drop();
    }
  },
);
