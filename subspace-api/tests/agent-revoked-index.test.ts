import { expect, test } from "bun:test";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import * as schema from "../src/schema";
import { credentialQuery } from "../src/stores/sign-in-queries";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

const fingerprint = "a".repeat(64);

interface PlanNode {
  readonly "Index Name"?: string;
  readonly Plans?: readonly PlanNode[];
}

const indexNames = (node: PlanNode): string[] => [
  ...(node["Index Name"] ? [node["Index Name"]] : []),
  ...(node.Plans ?? []).flatMap(indexNames),
];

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
      // The exact query `findRevokedCredentials` sends, from the shared query builder.
      const built = await Effect.runPromise(
        Effect.flatMap(Database, (db) => {
          const query = credentialQuery(schema);
          return Effect.sync(() =>
            db
              .select(query.fields)
              .from(schema.agentCredentials)
              .innerJoin(schema.users, query.memberJoin)
              .innerJoin(schema.organisations, query.organisationJoin)
              .leftJoin(schema.fleets, query.fleetJoin)
              .leftJoin(schema.ships, query.shipJoin)
              .leftJoin(schema.serviceAgents, query.serviceJoin)
              .leftJoin(schema.serviceIdentitySwitch, query.switchJoin)
              .where(query.revoked(fingerprint))
              .limit(2)
              .toSQL(),
          );
        }).pipe(Effect.provide(databaseLayer(database.url, 2))),
      );
      await database.client.query("BEGIN");
      // The table is empty here; force the planner to show the indexed access path.
      await database.client.query("SET LOCAL enable_seqscan = off");
      const { rows } = await database.client.query(
        `EXPLAIN (FORMAT JSON) ${built.sql}`,
        built.params,
      );
      await database.client.query("ROLLBACK");
      const plan = rows[0]["QUERY PLAN"][0].Plan as PlanNode;
      expect(indexNames(plan)).toContain("agent_credentials_revoked_fingerprint");
    } finally {
      await database.drop();
    }
  },
);
