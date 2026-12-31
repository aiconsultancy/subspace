import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";
import { postgresBackend, sqliteBackend, type WorkflowBackend } from "./workflow-store-fixture";

function trackerRefreshCases(
  run: (use: (backend: WorkflowBackend) => Effect.Effect<void, unknown>) => Promise<void>,
) {
  test("refreshes a tracker in another project when a child's state is deleted", () =>
    run((b) =>
      Effect.gen(function* () {
        const tracker = yield* b.seedIssue({
          number: 1,
          project: "other",
          stateId: b.otherStates.todo,
          type: "tracker",
        });
        yield* b.seedIssue({ number: 1, stateId: b.states.waiting, parentId: tracker });

        yield* b.remove(b.members.admin, b.states.waiting, {
          version: 1,
          replacementStateId: b.states.doing,
        });

        expect(yield* b.issue(tracker)).toMatchObject({
          stateId: b.otherStates.doing,
          version: 2,
        });
      }),
    ));

  test("recovers a stale tracker in another project when a child is renamed", () =>
    run((b) =>
      Effect.gen(function* () {
        const tracker = yield* b.seedIssue({
          number: 1,
          project: "other",
          stateId: b.otherStates.todo,
          type: "tracker",
        });
        const child = yield* b.seedIssue({
          number: 1,
          stateId: b.states.doing,
          parentId: tracker,
        });

        yield* b.renameIssue(b.members.admin, child);

        expect(yield* b.issue(tracker)).toMatchObject({
          stateId: b.otherStates.doing,
          version: 2,
        });
      }),
    ));
}

describe("SQLite workflow tracker refresh", () => {
  trackerRefreshCases((use) =>
    withSqlite((db, path) => Effect.flatMap(sqliteBackend(db, path), use)),
  );
});

describe.skipIf(!testDatabase)("PostgreSQL workflow tracker refresh", () => {
  let database: Awaited<ReturnType<typeof isolatedDatabase>>;
  beforeAll(async () => {
    database = await isolatedDatabase("workflow_tracker_refresh");
  });
  afterAll(async () => {
    await database?.drop();
  });
  trackerRefreshCases((use) =>
    Effect.runPromise(
      Effect.flatMap(Database, (db) => Effect.flatMap(postgresBackend(db, []), use)).pipe(
        Effect.provide(databaseLayer(database.url)),
      ),
    ),
  );
});
