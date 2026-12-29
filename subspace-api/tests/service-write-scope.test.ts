import { organisations } from "../src/db/sqlite-schema";
import { expect, test } from "bun:test";
import { Deferred, Effect, Fiber } from "effect";
import { Database, databaseLayer } from "../src/db";
import { openSqlite } from "../src/db/sqlite";
import {
  guardedServiceWrite,
  guardedServiceWriteSqlite,
  requireServiceWrite,
} from "../src/stores/service-switch/guard";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";
import { enableServiceIdentitiesForTest } from "./service-identity-stack";

const denied = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.result(effect), (result) =>
    expect(result).toMatchObject({ _tag: "Failure", failure: { status: 409 } }),
  );

const exercise = (...[tx, id, value]: Parameters<typeof requireServiceWrite>) =>
  Effect.gen(function* () {
    yield* requireServiceWrite(tx, id, value);
    yield* denied(requireServiceWrite(tx, crypto.randomUUID(), value));
    if (!value) throw new Error("Missing authority");
    yield* denied(requireServiceWrite(tx, id, { ...value }));
    yield* Fiber.join(yield* Effect.forkDetach(denied(requireServiceWrite(tx, id, value))));
    const release = yield* Deferred.make<void>();
    const check = requireServiceWrite(tx, id, value);
    const child = yield* Effect.forkDetach(Effect.andThen(Deferred.await(release), denied(check)));
    return Effect.gen(function* () {
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(child);
      yield* denied(check);
    });
  });

test.skipIf(!testDatabase)(
  "PostgreSQL requires the original open service transaction and fibre",
  async () => {
    const fixture = await isolatedDatabase("service_write");
    try {
      const { rows } = await fixture.client.query(
        "INSERT INTO organisations (provider, external_id) VALUES ('dev', 'service-write') RETURNING id",
      );
      const id = rows[0].id;
      const run = Effect.gen(function* () {
        const db = yield* Database;
        yield* denied(guardedServiceWrite(db, id, () => Effect.void));
        yield* Effect.promise(() => enableServiceIdentitiesForTest({ DATABASE_URL: fixture.url }));
        yield* db.transaction((tx) =>
          Effect.gen(function* () {
            yield* denied(guardedServiceWrite(tx, id, () => Effect.void));
            yield* denied(guardedServiceWrite(db, id, () => Effect.void));
          }),
        );
        const after = yield* guardedServiceWrite(db, id, (tx, value) =>
          Effect.gen(function* () {
            yield* tx.transaction((nested) =>
              Effect.gen(function* () {
                yield* denied(requireServiceWrite(nested, id, value));
                yield* denied(requireServiceWrite(tx, id, value));
              }),
            );
            return yield* exercise(tx, id, value);
          }),
        );
        yield* after;
      });
      await Effect.runPromise(run.pipe(Effect.provide(databaseLayer(fixture.url, 2))));
    } finally {
      await fixture.drop();
    }
  },
  30000,
);

test("SQLite requires the original open service transaction and fibre", async () => {
  const fixture = await isolatedSqliteDatabase();
  const second = await isolatedSqliteDatabase();
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* openSqlite(fixture.path);
          const [org] = yield* db
            .insert(organisations)
            .values({ provider: "dev", externalId: "service-write" })
            .returning({ id: organisations.id });
          if (!org) throw new Error("Missing test organisation");
          const { id } = org;
          yield* denied(guardedServiceWriteSqlite(db, id, () => Effect.void));
          yield* Effect.promise(() =>
            enableServiceIdentitiesForTest({
              DATABASE_BACKEND: "sqlite",
              SQLITE_DATABASE_PATH: fixture.path,
            }),
          );
          yield* db.transaction(() => denied(guardedServiceWriteSqlite(db, id, () => Effect.void)));
          const other = yield* openSqlite(second.path);
          const after = yield* guardedServiceWriteSqlite(db, id, (tx, value) =>
            Effect.gen(function* () {
              yield* tx.transaction((nested) => denied(requireServiceWrite(nested, id, value)));
              yield* other.transaction((foreign) =>
                denied(requireServiceWrite(foreign, id, value)),
              );
              return yield* exercise(tx, id, value);
            }),
          );
          yield* after;
        }),
      ),
    );
  } finally {
    await second.drop();
    await fixture.drop();
  }
}, 30000);
