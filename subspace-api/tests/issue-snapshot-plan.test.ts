import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { openSqlite } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import { snapshotQueries } from "../src/stores/issue-snapshot/query";
import { headRowsQuery } from "../src/stores/issue-snapshot/sqlite";
import { isolatedSqliteDatabase } from "./local-sqlite";

const ORG = "00000000-0000-4000-8000-000000000001";
const ISSUE_A = "00000000-0000-4000-8000-000000000101";
const ISSUE_B = "00000000-0000-4000-8000-000000000102";

describe("SQLite issue snapshot headRows query plan", () => {
  test("uses the covering issue_activity_head_idx index without a temp B-tree or full scan", async () => {
    const { path, drop } = await isolatedSqliteDatabase();
    try {
      const plan = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const db = yield* openSqlite(path);
            const facts = snapshotQueries(sqlite, ORG);
            const built = headRowsQuery(db, facts, [ISSUE_A, ISSUE_B]).toSQL();
            return yield* db.$client.unsafe<{ readonly detail: string }>(
              `EXPLAIN QUERY PLAN ${built.sql}`,
              built.params,
            );
          }),
        ),
      );
      const details = plan.map((row) => row.detail);
      expect(
        details.some((detail) => detail.includes("USING COVERING INDEX issue_activity_head_idx")),
      ).toBe(true);
      expect(details.some((detail) => detail.includes("TEMP B-TREE"))).toBe(false);
      expect(details.some((detail) => detail.startsWith("SCAN "))).toBe(false);
    } finally {
      await drop();
    }
  });
});
