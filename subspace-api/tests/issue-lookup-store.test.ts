import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { readIssue } from "../src/issues";
import { isProblem } from "../src/problems";
import * as postgres from "../src/schema";
import { lookupIssueSqlite } from "../src/stores/issue-lookup/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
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
