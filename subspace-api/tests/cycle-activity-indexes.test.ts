import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

const cycle = "issues_organisation_cycle_idx";
const activity = "issue_activity_head_idx";
const duplicate = "issue_activity_organisation_id_issue_id_created_at_index";

test.skipIf(!testDatabase)("PostgreSQL migrates cycle and activity access paths", async () => {
  const { client, drop } = await isolatedDatabase("cycle_activity_indexes");
  try {
    const { rows } = await client.query<{ indexname: string; indexdef: string }>(
      "select indexname, indexdef from pg_indexes where schemaname = 'public' and indexname = any($1)",
      [[cycle, activity, duplicate]],
    );
    const indexes = new Map(rows.map(({ indexname, indexdef }) => [indexname, indexdef]));
    expect(indexes.get(cycle)).toEndWith("(organisation_id, cycle_id)");
    expect(indexes.get(activity)).toEndWith("(organisation_id, issue_id, created_at, id)");
    expect(indexes.has(duplicate)).toBe(false);
  } finally {
    await drop();
  }
});

test("SQLite migrates cycle and activity access paths", () =>
  withSqlite((db) =>
    Effect.gen(function* () {
      const columns = (name: string) =>
        db.all<{ name: string }>(sql`select name from pragma_index_info(${name}) order by seqno`);
      expect((yield* columns(cycle)).map(({ name }) => name)).toEqual([
        "organisation_id",
        "cycle_id",
      ]);
      expect((yield* columns(activity)).map(({ name }) => name)).toEqual([
        "organisation_id",
        "issue_id",
        "created_at",
        "id",
      ]);
      expect(yield* columns(duplicate)).toEqual([]);
    }),
  ));
