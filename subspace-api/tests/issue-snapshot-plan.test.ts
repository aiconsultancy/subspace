import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { Effect } from "effect";
import { sqliteReferenceIds } from "../src/db/reference-ids";
import { openSqlite } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import { snapshotCountsPostgres } from "../src/stores/issue-snapshot/postgres";
import { snapshotQueries } from "../src/stores/issue-snapshot/query";
import { headRowsQuery } from "../src/stores/issue-snapshot/sqlite";
import { isolatedSqliteDatabase, withSqlite } from "./local-sqlite";

const ORG = "00000000-0000-4000-8000-000000000001";
const ISSUE_A = "00000000-0000-4000-8000-000000000101";
const ISSUE_B = "00000000-0000-4000-8000-000000000102";

describe("SQLite issue snapshot headRows query plan", () => {
  test("steps once into the head index for each issue and reads no other activity", async () => {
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
      expect(details.filter((detail) => / (issue_activity|entry) /.test(detail))).toEqual([
        expect.stringMatching(/^SEARCH issue_activity .*\(id=\?\)$/),
        expect.stringContaining("SEARCH entry USING INDEX issue_activity_head_idx"),
      ]);
      expect(details.filter((detail) => /TEMP B-TREE|^SCAN /.test(detail))).toEqual([]);
    } finally {
      await drop();
    }
  });
});

test("SQLite finds the blockers and the parents of a page by their IDs", () =>
  withSqlite((db) =>
    Effect.gen(function* () {
      const facts = snapshotQueries(sqlite, ORG);
      const readable = sql`(select ${sqlite.projects.id} from ${sqlite.projects})`;
      const plan = yield* db.all<{ readonly detail: string }>(
        sql`explain query plan ${facts.counts(sqliteReferenceIds, [ISSUE_A], [ISSUE_B], readable)}`,
      );
      const byId = expect.stringContaining("(organisation_id=? AND id=?)");
      // A search by kind would read every blocking relation, and one by project every issue that
      // a scoped member can see. The issues are the blockers and the parents.
      expect(
        plan.map(({ detail }) => detail).filter((d) => / (issue_relations|issues) /.test(d)),
      ).toEqual([expect.stringContaining("(organisation_id=? AND target_id=?)"), byId, byId]);
    }),
  ));

test("PostgreSQL binds the issues of a page as arrays, as a cycle can hold any number", () => {
  const bound = (ids: string[]) =>
    new PgDialect().sqlToQuery(snapshotCountsPostgres(ORG, ids, [], undefined)).params.length;
  expect(bound([ISSUE_A, ISSUE_B])).toBe(bound([ISSUE_A]));
});
