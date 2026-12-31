import { describe, expect, test } from "bun:test";
import { SqliteClient } from "@effect/sql-sqlite-bun/SqliteClient";
import { eq } from "drizzle-orm";
import * as SqliteDrizzle from "drizzle-orm/effect-sqlite-bun";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { readIssue } from "../src/issues";
import { isProblem } from "../src/problems";
import * as postgres from "../src/schema";
import { lookupIssueSqlite, lookupIssuesSqlite } from "../src/stores/issue-lookup/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { id, ids, seedSqlite, seedSqlitePlanIssues } from "./issue-write-fixture";
import { withSqlite } from "./local-sqlite";

function seedRows() {
  const organisationId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const stateId = crypto.randomUUID();
  const issueId = "abcdef00-0000-4000-8000-000000000001";
  const otherIssueId = crypto.randomUUID();
  const issue = {
    id: issueId,
    organisationId,
    projectId,
    createdById: userId,
    stateId,
    title: "Moved issue",
    summary: "Retain the reference after moving.",
    identifier: "NAV-2",
    number: 2,
    version: 3,
  };
  return {
    organisation: { id: organisationId, provider: "dev" as const, externalId: organisationId },
    user: {
      id: userId,
      organisationId,
      subject: "navigator@example.com",
      displayName: "Navigator",
    },
    project: {
      id: projectId,
      organisationId,
      key: "NAV",
      name: "Navigation",
      leadId: userId,
      createdByUserId: userId,
      defaultStateId: stateId,
    },
    state: {
      id: stateId,
      organisationId,
      projectId,
      name: "Todo",
      type: "unstarted" as const,
      position: 0,
    },
    issue,
    collision: { ...issue, id: otherIssueId, identifier: "NAV-1", number: 1 },
    alias: { organisationId, identifier: "NAV-1", issueId },
  };
}

function foreignRows() {
  const rows = seedRows();
  const issue = { ...rows.issue, id: crypto.randomUUID() };
  return {
    ...rows,
    issue,
    alias: { organisationId: rows.organisation.id, identifier: "NAV-2", issueId: issue.id },
  };
}

type Lookup = (
  organisationId: string,
  reference: string,
) => Effect.Effect<{ id: string; identifier: string; version: number } | undefined, unknown>;

function checkIssueLookup(
  lookup: Lookup,
  fixture: ReturnType<typeof seedRows>,
  foreign: ReturnType<typeof foreignRows>,
) {
  return Effect.gen(function* () {
    const { id: organisationId } = fixture.organisation;
    const { id, identifier, version } = fixture.issue;
    for (const reference of ["nav-2", "nav-1", id, id.toUpperCase()]) {
      expect(yield* lookup(organisationId, reference)).toMatchObject({ id, identifier, version });
    }
    expect(yield* lookup(organisationId, fixture.collision.id)).toMatchObject({
      id: fixture.collision.id,
      identifier: "NAV-1",
    });
    expect(yield* lookup(foreign.organisation.id, id)).toBeUndefined();
    expect(yield* lookup(foreign.organisation.id, "nav-1")).toBeUndefined();
    expect(yield* lookup(foreign.organisation.id, "nav-2")).toMatchObject({ id: foreign.issue.id });
    expect(yield* lookup(organisationId, "NAV-3")).toBeUndefined();
  });
}

describe("issue reference lookup", () => {
  test("SQLite resolves moved aliases before live identifiers and limits lookup to the organisation", async () => {
    await withSqlite((db) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const home = seedRows();
          const foreign = foreignRows();
          for (const data of [home, foreign]) {
            yield* tx.insert(sqlite.organisations).values(data.organisation);
            yield* tx.insert(sqlite.users).values(data.user);
            yield* tx.insert(sqlite.projects).values(data.project);
            yield* tx
              .insert(sqlite.states)
              .values({ ...data.state, ...workflowStateNameValues(data.state) });
            yield* tx
              .insert(sqlite.issues)
              .values({ ...data.issue, ...issueTextValues(data.issue) });
            yield* tx.insert(sqlite.issueAliases).values(data.alias);
          }
          yield* tx
            .insert(sqlite.issues)
            .values({ ...home.collision, ...issueTextValues(home.collision) });
          yield* checkIssueLookup(
            (organisationId, reference) => lookupIssueSqlite(tx, organisationId, reference),
            home,
            foreign,
          );
        }),
      ),
    );
  });

  test.skipIf(!testDatabase)(
    "the PostgreSQL wrapper resolves the same aliases and keeps missing references as 404",
    async () => {
      const fixture = await isolatedDatabase("issue_lookup");
      try {
        await Effect.runPromise(
          Effect.gen(function* () {
            const db = yield* Database;
            yield* db.transaction((tx) =>
              Effect.gen(function* () {
                const home = seedRows();
                const foreign = foreignRows();
                for (const data of [home, foreign]) {
                  yield* tx.insert(postgres.organisations).values(data.organisation);
                  yield* tx.insert(postgres.users).values(data.user);
                  yield* tx.insert(postgres.projects).values(data.project);
                  yield* tx.insert(postgres.states).values(data.state);
                  yield* tx.insert(postgres.issues).values(data.issue);
                  yield* tx.insert(postgres.issueAliases).values(data.alias);
                }
                yield* tx.insert(postgres.issues).values(home.collision);
                const [member] = yield* tx
                  .select()
                  .from(postgres.users)
                  .where(eq(postgres.users.id, home.user.id));
                yield* checkIssueLookup(
                  (organisationId, reference) =>
                    Effect.catch(
                      readIssue(tx, { ...member!, organisationId }, reference),
                      (error) => {
                        expect(isProblem(error) && error.status).toBe(404);
                        return Effect.succeed(undefined);
                      },
                    ),
                  home,
                  foreign,
                );
              }),
            );
          }).pipe(Effect.provide(databaseLayer(fixture.url))),
        );
      } finally {
        await fixture.drop();
      }
    },
  );
});

test("SQLite bulk references probe the issue ID and identifier indexes with and without statistics", () =>
  withSqlite((connection) =>
    Effect.gen(function* () {
      yield* seedSqlite(connection);
      yield* seedSqlitePlanIssues(connection);
      const statements: { sql: string; params: unknown[] }[] = [];
      const db = yield* SqliteDrizzle.make().pipe(
        Effect.provide(
          SqliteDrizzle.EffectLogger.layerFromDrizzle({
            logQuery: (sql, params) => statements.push({ sql, params }),
          }),
        ),
        Effect.provide(SqliteDrizzle.DefaultServices),
        Effect.provideService(SqliteClient, connection.$client),
      );
      const cases = [
        { references: [id(1000)], expected: [id(1000)], columns: ["id"] },
        { references: ["SRC-1001"], expected: [id(1001)], columns: ["identifier"] },
        {
          references: [id(1000), "SRC-1001"],
          expected: [id(1000), id(1001)],
          columns: ["id", "identifier"],
        },
      ];
      const plans = [];
      for (const analysed of [false, true]) {
        if (analysed) yield* connection.$client.unsafe("ANALYZE");
        for (const { references, expected, columns } of cases) {
          statements.length = 0;
          const rows = yield* lookupIssuesSqlite(db, ids.org, references, null);
          expect(rows.map((row) => row?.id)).toEqual(expected);
          const issueQueries = statements.filter(({ sql }) => sql.includes('from "issues"'));
          expect(issueQueries).toHaveLength(1);
          const { sql, params } = issueQueries[0]!;
          const plan = yield* connection.$client.unsafe<{ detail: string }>(
            `EXPLAIN QUERY PLAN ${sql}`,
            params,
          );
          plans.push({ analysed, columns, details: plan.map(({ detail }) => detail) });
        }
      }
      for (const { analysed, columns, details } of plans) {
        const accesses = details.filter((detail) => /^(SEARCH|SCAN) issues\b/.test(detail));
        expect(accesses, JSON.stringify({ analysed, columns, details })).toEqual(
          columns.map((column) =>
            expect.stringMatching(
              new RegExp(`^SEARCH issues USING .*\\((organisation_id=\\? AND )?${column}=\\?\\)$`),
            ),
          ),
        );
      }
    }),
  ));
