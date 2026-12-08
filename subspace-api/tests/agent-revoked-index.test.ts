import { expect, test } from "bun:test";
import { Effect } from "effect";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

const fingerprint = "a".repeat(64);

test("SQLite plans a revoked fingerprint lookup with the partial index", () =>
  withSqlite((db) =>
    Effect.gen(function* () {
      const rows = yield* db.$client<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN SELECT id FROM agent_credentials
        WHERE fingerprint = ${fingerprint} AND revoked_at IS NOT NULL
      `;
      expect(rows.map((row) => row.detail).join("\n")).toContain(
        "agent_credentials_revoked_fingerprint",
      );
    }),
  ));

test.skipIf(!testDatabase)(
  "PostgreSQL plans a revoked fingerprint lookup with the partial index",
  async () => {
    const database = await isolatedDatabase("agent_revoked_index");
    try {
      await database.client.query("BEGIN");
      // The table is empty here; force the planner to show the indexed access path.
      await database.client.query("SET LOCAL enable_seqscan = off");
      const { rows } = await database.client.query(
        "EXPLAIN (FORMAT JSON) SELECT id FROM agent_credentials WHERE fingerprint = $1 AND revoked_at IS NOT NULL",
        [fingerprint],
      );
      await database.client.query("ROLLBACK");
      const plan = rows[0]["QUERY PLAN"][0].Plan as {
        readonly "Index Name"?: string;
        readonly Plans?: readonly { readonly "Index Name"?: string }[];
      };
      const names = [
        plan["Index Name"],
        ...(plan.Plans ?? []).map((child) => child["Index Name"]),
      ].filter(Boolean);
      expect(names).toContain("agent_credentials_revoked_fingerprint");
    } finally {
      await database.drop();
    }
  },
);
