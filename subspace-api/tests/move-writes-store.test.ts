import { insertIssueDocumentsPostgres, insertIssueDocumentsSqlite } from "./issue-document-fixture";
import { describe, expect, test } from "bun:test";
import { SqliteClient } from "@effect/sql-sqlite-bun/SqliteClient";
import { asc, eq } from "drizzle-orm";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import * as SqliteDrizzle from "drizzle-orm/effect-sqlite-bun";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import { issueTextValues } from "../src/db/sqlite-issue-text";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import { moveIssue, previewMove } from "../src/moves";
import * as postgres from "../src/schema";
import {
  type IssueActivityPublisher,
  sqliteIssueActivity,
} from "../src/stores/issue-activity/sqlite";
import { movePlanningSqlite, previewMoveSqlite } from "../src/stores/move-planning/sqlite";
import { movePlanningPostgres } from "../src/stores/move-planning/postgres";
import type { MoveRequest } from "../src/stores/move-writes/policy";
import { moveIssueSqlite } from "../src/stores/move-writes/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase, withSqlite } from "./local-sqlite";
import { id, ids, seedPostgres, seedSqlite } from "./issue-write-fixture";

// One move fixture, seeded into a migrated SQLite file and a migrated PostgreSQL database. Each
// scenario gets a fresh database, so the same writes can be compared across the two engines.

type Outcome<A> = { readonly value: A } | { readonly error: unknown };
type Preview = { readonly token: string; readonly issues: readonly Moved[] };
type MoveQuery = { readonly destinationProjectId: string; readonly version: number };
type WriteResult = {
  readonly issue: { readonly id: string; readonly identifier: string };
  readonly moved: readonly Moved[];
};
type Moved = {
  readonly id: string;
  readonly version: number;
  readonly oldIdentifier: string;
  readonly newIdentifier: string;
  readonly stateId: string;
  readonly stateName: string;
  readonly cycleCleared: boolean;
  readonly milestoneCleared: boolean;
  readonly estimateCleared: boolean;
  readonly parentDetached: boolean;
  readonly archived: boolean;
};
type IssueRow = {
  readonly id: string;
  readonly identifier: string;
  readonly projectId: string;
  readonly number: number;
  readonly version: number;
  readonly stateId: string;
  readonly parentId: string | null;
};
type State = {
  readonly issues: readonly IssueRow[];
  readonly aliases: readonly { readonly identifier: string; readonly issueId: string }[];
  readonly nextIssueNumber: Record<string, number>;
  readonly movedActivity: number;
};

type Backend = {
  readonly preview: (reference: string, input: MoveQuery) => Promise<Outcome<Preview>>;
  readonly write: (reference: string, input: MoveRequest) => Promise<Outcome<WriteResult>>;
  readonly writeAll: (
    requests: readonly { readonly reference: string; readonly input: MoveRequest }[],
  ) => Promise<Outcome<WriteResult>[]>;
  readonly state: () => Promise<State>;
  readonly addDescendants: (projectId: string, start: number, count: number) => Promise<void>;
  readonly setDestinationCounter: (nextIssueNumber: number) => Promise<void>;
  readonly blockDestinationIdentifier: () => Promise<void>;
  readonly requireDestinationApproval: () => Promise<void>;
  readonly events: readonly string[];
  readonly close: () => Promise<void>;
};

const toDst: MoveQuery = { destinationProjectId: ids.dst, version: 3 };
const standaloneToDst: MoveQuery = { destinationProjectId: ids.dst, version: 1 };

const staleDetail = "The move changed. Request a fresh preview.";
const document = {
  id: id(50),
  organisationId: ids.org,
  issueId: ids.root,
  originalProjectId: ids.src,
  reference: "SRC-DOC-1",
  type: "spec" as const,
  authorId: ids.member,
};
const revision = {
  organisationId: ids.org,
  documentId: document.id,
  number: 1,
  title: "Draft specification",
  content: "Work in progress.",
  authorId: ids.member,
};

const expectedMoved: Moved[] = [
  {
    id: ids.root,
    version: 4,
    oldIdentifier: "SRC-1",
    newIdentifier: "DST-5",
    stateId: ids.dstBacklog,
    stateName: "Queued",
    cycleCleared: false,
    milestoneCleared: false,
    estimateCleared: false,
    parentDetached: false,
    archived: false,
  },
  {
    id: ids.child,
    version: 2,
    oldIdentifier: "SRC-2",
    newIdentifier: "DST-6",
    stateId: ids.dstBacklog,
    stateName: "Queued",
    cycleCleared: false,
    milestoneCleared: false,
    estimateCleared: false,
    parentDetached: false,
    archived: false,
  },
];

const outcome = <A, R>(effect: Effect.Effect<A, unknown, R>): Effect.Effect<Outcome<A>, never, R> =>
  Effect.match(effect, {
    onFailure: (error): Outcome<A> => ({ error }),
    onSuccess: (value): Outcome<A> => ({ value }),
  });

const byId = <T extends { readonly id: string }>(rows: readonly T[]) =>
  [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

function descendantRows(projectId: string, start: number, count: number) {
  const source = projectId === ids.src;
  return Array.from({ length: count }, (_, index) => {
    const number = start + index;
    return {
      id: id(1000 + number),
      organisationId: ids.org,
      projectId,
      stateId: source ? ids.srcBacklog : ids.dstBacklog,
      createdById: ids.member,
      parentId: ids.root,
      number,
      identifier: `${source ? "SRC" : "DST"}-${number}`,
      title: "Sub-issue",
      summary: "Move boundary fixture.",
    };
  });
}

function stateOf(rows: {
  readonly issues: readonly IssueRow[];
  readonly aliases: State["aliases"];
  readonly projects: readonly { readonly key: string; readonly next: number }[];
  readonly moved: number;
}): State {
  return {
    issues: byId(rows.issues),
    aliases: [...rows.aliases].sort((a, b) => (a.identifier < b.identifier ? -1 : 1)),
    nextIssueNumber: Object.fromEntries(rows.projects.map(({ key, next }) => [key, next])),
    movedActivity: rows.moved,
  };
}

const preview = (b: Backend, reference: string, input: MoveQuery) =>
  b.preview(reference, input).then((result) => {
    if (!("value" in result))
      throw new Error(`Expected a preview: ${JSON.stringify(result.error)}`);
    return result.value.token;
  });

async function openSqliteBackend(): Promise<Backend> {
  const { path, drop } = await isolatedSqliteDatabase();
  const events: string[] = [];
  const publish: IssueActivityPublisher = (payload) => Effect.sync(() => void events.push(payload));
  const run = <A, E>(use: (db: SqliteDatabase) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(path), use)));
  const memberOf = (db: SqliteDatabase) =>
    db
      .select()
      .from(sqlite.users)
      .where(eq(sqlite.users.id, ids.member))
      .pipe(Effect.map(([row]) => row as Member));
  const read = (db: SqliteDatabase) =>
    Effect.all({
      issues: db
        .select({
          id: sqlite.issues.id,
          identifier: sqlite.issues.identifier,
          projectId: sqlite.issues.projectId,
          number: sqlite.issues.number,
          version: sqlite.issues.version,
          stateId: sqlite.issues.stateId,
          parentId: sqlite.issues.parentId,
        })
        .from(sqlite.issues),
      aliases: db
        .select({
          identifier: sqlite.issueAliases.identifier,
          issueId: sqlite.issueAliases.issueId,
        })
        .from(sqlite.issueAliases)
        .orderBy(asc(sqlite.issueAliases.identifier)),
      projects: db
        .select({ key: sqlite.projects.key, next: sqlite.projects.nextIssueNumber })
        .from(sqlite.projects),
      moved: db
        .select({ id: sqlite.issueActivity.id })
        .from(sqlite.issueActivity)
        .where(eq(sqlite.issueActivity.kind, "issue.moved")),
    });
  await run(seedSqlite);
  return {
    events,
    preview: (reference, input) =>
      run((db) =>
        outcome(
          Effect.flatMap(memberOf(db), (member) => previewMoveSqlite(db, member, reference, input)),
        ),
      ),
    write: (reference, input) =>
      run((db) =>
        outcome(
          Effect.flatMap(memberOf(db), (member) =>
            moveIssueSqlite(sqliteIssueActivity(db, publish), member, reference, input),
          ),
        ),
      ),
    writeAll: (requests) =>
      run((db) =>
        Effect.flatMap(memberOf(db), (member) =>
          Effect.all(
            requests.map(({ reference, input }) =>
              outcome(moveIssueSqlite(sqliteIssueActivity(db, publish), member, reference, input)),
            ),
            { concurrency: "unbounded" },
          ),
        ),
      ),
    state: () =>
      run((db) =>
        Effect.map(read(db), (rows) =>
          stateOf({
            issues: rows.issues,
            aliases: rows.aliases,
            projects: rows.projects,
            moved: rows.moved.length,
          }),
        ),
      ),
    addDescendants: (projectId, start, count) =>
      run((db) =>
        db
          .insert(sqlite.issues)
          .values(
            descendantRows(projectId, start, count).map((row) => ({
              ...row,
              ...issueTextValues(row),
            })),
          )
          .pipe(Effect.asVoid),
      ),
    setDestinationCounter: (nextIssueNumber) =>
      run((db) =>
        db
          .update(sqlite.projects)
          .set({ nextIssueNumber })
          .where(eq(sqlite.projects.id, ids.dst))
          .pipe(Effect.asVoid),
      ),
    blockDestinationIdentifier: () =>
      run((db) =>
        db
          .update(sqlite.issues)
          .set({ identifier: "DST-6" })
          .where(eq(sqlite.issues.id, ids.blocker))
          .pipe(Effect.asVoid),
      ),
    requireDestinationApproval: () =>
      run((db) =>
        db.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx
              .update(sqlite.projects)
              .set({ requiredHumanApprovalTypes: ["spec"] })
              .where(eq(sqlite.projects.id, ids.dst));
            yield* tx
              .update(sqlite.issues)
              .set({ readyForAgents: true })
              .where(eq(sqlite.issues.id, ids.root));
            yield* insertIssueDocumentsSqlite(tx, document);
            yield* tx.insert(sqlite.documentRevisions).values(revision);
          }),
        ),
      ),
    close: drop,
  };
}

async function openPostgresBackend(): Promise<Backend> {
  const database = await isolatedDatabase("move_writes");
  const layer = databaseLayer(database.url, 2);
  const run = <A, E>(effect: Effect.Effect<A, E, Database | SelectedDatabase>) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer)));
  const memberOf = Effect.flatMap(Database, (db) =>
    db
      .select()
      .from(postgres.users)
      .where(eq(postgres.users.id, ids.member))
      .pipe(Effect.map(([row]) => row as Member)),
  );
  const read = Effect.flatMap(Database, (db) =>
    Effect.all({
      issues: db
        .select({
          id: postgres.issues.id,
          identifier: postgres.issues.identifier,
          projectId: postgres.issues.projectId,
          number: postgres.issues.number,
          version: postgres.issues.version,
          stateId: postgres.issues.stateId,
          parentId: postgres.issues.parentId,
        })
        .from(postgres.issues),
      aliases: db
        .select({
          identifier: postgres.issueAliases.identifier,
          issueId: postgres.issueAliases.issueId,
        })
        .from(postgres.issueAliases)
        .orderBy(asc(postgres.issueAliases.identifier)),
      projects: db
        .select({ key: postgres.projects.key, next: postgres.projects.nextIssueNumber })
        .from(postgres.projects),
      moved: db
        .select({ id: postgres.issueActivity.id })
        .from(postgres.issueActivity)
        .where(eq(postgres.issueActivity.kind, "issue.moved")),
    }),
  );
  await run(Effect.flatMap(Database, seedPostgres));
  return {
    events: [],
    preview: (reference, input) =>
      run(outcome(Effect.flatMap(memberOf, (member) => previewMove(member, reference, input)))),
    write: (reference, input) =>
      run(outcome(Effect.flatMap(memberOf, (member) => moveIssue(member, reference, input)))),
    writeAll: (requests) =>
      run(
        Effect.flatMap(memberOf, (member) =>
          Effect.all(
            requests.map(({ reference, input }) => outcome(moveIssue(member, reference, input))),
            { concurrency: "unbounded" },
          ),
        ),
      ),
    state: () =>
      run(
        Effect.map(read, (rows) =>
          stateOf({
            issues: rows.issues,
            aliases: rows.aliases,
            projects: rows.projects,
            moved: rows.moved.length,
          }),
        ),
      ),
    addDescendants: (projectId, start, count) =>
      run(
        Effect.flatMap(Database, (db) =>
          db
            .insert(postgres.issues)
            .values(descendantRows(projectId, start, count))
            .pipe(Effect.asVoid),
        ),
      ),
    setDestinationCounter: (nextIssueNumber) =>
      run(
        Effect.flatMap(Database, (db) =>
          db
            .update(postgres.projects)
            .set({ nextIssueNumber })
            .where(eq(postgres.projects.id, ids.dst))
            .pipe(Effect.asVoid),
        ),
      ),
    blockDestinationIdentifier: () =>
      run(
        Effect.flatMap(Database, (db) =>
          db
            .update(postgres.issues)
            .set({ identifier: "DST-6" })
            .where(eq(postgres.issues.id, ids.blocker))
            .pipe(Effect.asVoid),
        ),
      ),
    requireDestinationApproval: () =>
      run(
        Effect.flatMap(Database, (db) =>
          db.transaction((tx) =>
            Effect.gen(function* () {
              yield* tx
                .update(postgres.projects)
                .set({ requiredHumanApprovalTypes: ["spec"] })
                .where(eq(postgres.projects.id, ids.dst));
              yield* tx
                .update(postgres.issues)
                .set({ readyForAgents: true })
                .where(eq(postgres.issues.id, ids.root));
              yield* insertIssueDocumentsPostgres(tx, document);
              yield* tx.insert(postgres.documentRevisions).values(revision);
            }),
          ),
        ),
      ),
    close: database.drop,
  };
}

function scenarios(open: () => Promise<Backend>) {
  const withBackend = async (use: (backend: Backend) => Promise<void>) => {
    const backend = await open();
    try {
      await use(backend);
    } finally {
      await backend.close();
    }
  };

  test("moves the subtree, aliases the old identifiers and advances the destination counter", () =>
    withBackend(async (b) => {
      const token = await preview(b, ids.root, toDst);
      const result = await b.write(ids.root, { ...toDst, token });
      expect(result).toEqual({
        value: {
          issue: expect.objectContaining({ id: ids.root, identifier: "DST-5" }),
          moved: expectedMoved,
        },
      });
      const state = await b.state();
      expect(state.issues).toEqual(
        byId([
          {
            id: ids.root,
            identifier: "DST-5",
            projectId: ids.dst,
            number: 5,
            version: 4,
            stateId: ids.dstBacklog,
            parentId: null,
          },
          {
            id: ids.child,
            identifier: "DST-6",
            projectId: ids.dst,
            number: 6,
            version: 2,
            stateId: ids.dstBacklog,
            parentId: ids.root,
          },
          {
            id: ids.standalone,
            identifier: "SRC-3",
            projectId: ids.src,
            number: 3,
            version: 1,
            stateId: ids.srcBacklog,
            parentId: null,
          },
          {
            id: ids.blocker,
            identifier: "DST-9",
            projectId: ids.dst,
            number: 9,
            version: 1,
            stateId: ids.dstBacklog,
            parentId: null,
          },
        ]),
      );
      expect(state.aliases).toEqual([
        { identifier: "SRC-1", issueId: ids.root },
        { identifier: "SRC-2", issueId: ids.child },
      ]);
      expect(state.nextIssueNumber).toEqual({ SRC: 4, DST: 7 });
      expect(state.movedActivity).toBe(2);
    }));

  test("a move by an old identifier resolves through its alias", () =>
    withBackend(async (b) => {
      await b.write(ids.root, { ...toDst, token: await preview(b, ids.root, toDst) });
      const backQuery = { destinationProjectId: ids.src, version: 4 };
      const token = await preview(b, "src-1", backQuery);
      const result = await b.write("src-1", { ...backQuery, token });
      expect(result).toEqual({
        value: expect.objectContaining({
          issue: expect.objectContaining({ id: ids.root, identifier: "SRC-4" }),
        }),
      });
      const state = await b.state();
      expect(state.aliases.map(({ identifier }) => identifier)).toEqual([
        "DST-5",
        "DST-6",
        "SRC-1",
        "SRC-2",
      ]);
    }));

  test("refuses a stale plan and a 501-issue move without changing rows", () =>
    withBackend(async (b) => {
      const token = await preview(b, ids.root, toDst);
      const before = await b.state();
      await b.setDestinationCounter(6);
      const result = await b.write(ids.root, { ...toDst, token });
      expect(result).toEqual({
        error: expect.objectContaining({ status: 409, detail: staleDetail }),
      });
      const state = await b.state();
      expect(state.issues).toEqual(before.issues);
      expect(state.aliases).toEqual([]);
      expect(state.nextIssueNumber).toEqual({ SRC: 4, DST: 6 });
      expect(state.movedActivity).toBe(0);

      await b.addDescendants(ids.src, 1000, 498);
      const boundary = await b.preview(ids.root, toDst);
      if (!("value" in boundary))
        throw new Error(`The 500-issue preview failed: ${JSON.stringify(boundary.error)}`);
      expect(boundary.value.issues).toHaveLength(500);
      await b.addDescendants(ids.src, 1498, 1);
      const oversized = await b.state();
      expect(await b.write(ids.root, { ...toDst, token: boundary.value.token })).toEqual({
        error: expect.objectContaining({
          status: 409,
          detail: "At most 500 issues can move in one request.",
        }),
      });
      expect(await b.state()).toEqual(oversized);
      expect(b.events).toEqual([]);
    }));

  test("a ready issue cannot move into a project that requires its unapproved specification", () =>
    withBackend(async (b) => {
      await b.requireDestinationApproval();
      const token = await preview(b, ids.root, toDst);
      const before = await b.state();
      expect(await b.write(ids.root, { ...toDst, token })).toEqual({
        error: expect.objectContaining({
          status: 409,
          detail: "SRC-DOC-1 needs human approval of revision 1.",
        }),
      });
      expect(await b.state()).toEqual(before);
      expect(b.events).toEqual([]);
    }));

  test("of two moves planned against the same counter, the second is refused", () =>
    withBackend(async (b) => {
      const rootToken = await preview(b, ids.root, toDst);
      const standaloneToken = await preview(b, ids.standalone, standaloneToDst);
      const results = await b.writeAll([
        { reference: ids.root, input: { ...toDst, token: rootToken } },
        { reference: ids.standalone, input: { ...standaloneToDst, token: standaloneToken } },
      ]);
      const succeeded = results.filter((result) => "value" in result);
      const refused = results.filter((result) => "error" in result);
      expect(succeeded).toHaveLength(1);
      expect(refused).toEqual([
        { error: expect.objectContaining({ status: 409, detail: staleDetail }) },
      ]);
      const [winner] = succeeded;
      if (!winner || !("value" in winner)) throw new Error("Expected one successful move.");
      const state = await b.state();
      expect(state.movedActivity).toBe(winner.value.moved.length);
      expect(state.nextIssueNumber.DST).toBe(5 + winner.value.moved.length);
    }));

  test("a failure after related rows are written rolls them all back", () =>
    withBackend(async (b) => {
      const token = await preview(b, ids.root, toDst);
      const before = await b.state();
      await b.blockDestinationIdentifier();
      const blocked = await b.state();
      const result = await b.write(ids.root, { ...toDst, token });
      expect(result).toHaveProperty("error");
      const state = await b.state();
      expect(state.aliases).toEqual([]);
      expect(state.nextIssueNumber).toEqual(blocked.nextIssueNumber);
      expect(state.movedActivity).toBe(0);
      expect(state.issues.find(({ id }) => id === ids.root)).toEqual(
        before.issues.find(({ id }) => id === ids.root),
      );
      expect(b.events).toEqual([]);
    }));
}

describe("the SQLite move write", () => {
  scenarios(openSqliteBackend);

  test("publishes both project payloads for each moved issue, after commit", async () => {
    const b = await openSqliteBackend();
    try {
      const token = await preview(b, ids.root, toDst);
      await b.write(ids.root, { ...toDst, token });
      const sent = b.events
        .map((payload) => JSON.parse(payload) as Record<string, string | null>)
        .map(
          ({ projectKey, identifier, parentIdentifier }) =>
            `${projectKey} ${identifier} under ${parentIdentifier}`,
        )
        .sort();
      expect(sent).toEqual([
        "DST DST-5 under null",
        "DST DST-6 under DST-5",
        "SRC DST-5 under null",
        "SRC DST-6 under DST-5",
      ]);
    } finally {
      await b.close();
    }
  });
});

describe.skipIf(!testDatabase)("the PostgreSQL move write", () => {
  scenarios(openPostgresBackend);
});

test("SQLite stops probing after a level fills the move limit", () =>
  withSqlite((connection) =>
    Effect.gen(function* () {
      yield* seedSqlite(connection);
      // The root has 501 children, including SRC-2, with one grandchild under each.
      yield* connection.$client.unsafe(
        `with recursive numbers(n) as (select 1000 union all select n + 1 from numbers where n < 2000)
         insert into issues (
           id, organisation_id, project_id, state_id, created_by_id, number, identifier,
           title, title_key, summary, summary_key, parent_id
         )
         select printf('00000000-0000-4000-8000-%012x', n), ?, ?, ?, ?, n, 'SRC-' || n,
           'Issue', 'issue', 'Fixture.', 'fixture.',
           case when n < 1500 then ? when n = 1500 then ?
             else printf('00000000-0000-4000-8000-%012x', n - 501) end
         from numbers`,
        [ids.org, ids.src, ids.srcBacklog, ids.member, ids.root, ids.child],
      );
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
      yield* db.transaction((tx) =>
        Effect.gen(function* () {
          const planning = movePlanningSqlite(tx);
          statements.length = 0;
          const oversized = yield* planning.subtree(ids.org, ids.root, false);
          expect(oversized).toHaveLength(501);
          expect(statements).toHaveLength(2);
          const [children, issues] = statements;
          const accesses = yield* Effect.forEach([children!, issues!], ({ sql, params }) =>
            Effect.map(
              connection.$client.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params),
              (plan) => plan.map(({ detail }) => detail).join("\n"),
            ),
          );
          expect(accesses[0]).toMatch(
            /SEARCH issues USING COVERING INDEX issues_parent_order_idx \(organisation_id=\? AND parent_id=\?\)/,
          );
          expect(accesses[1]).toMatch(/SEARCH issues USING .*\(organisation_id=\? AND id=\?\)/);
          const childRows = yield* connection.$client.unsafe<{ id: string }>(
            children!.sql,
            children!.params,
          );
          expect(childRows).toHaveLength(500);
          // With fewer children than the limit, the next level fills only what is left.
          yield* connection.$client.unsafe(
            "update issues set parent_id = null where parent_id = ? and number between 1000 and 1002",
            [ids.root],
          );
          statements.length = 0;
          expect(yield* planning.subtree(ids.org, ids.root, false)).toHaveLength(501);
          const levels = yield* Effect.forEach(statements.slice(0, -1), ({ sql, params }) =>
            connection.$client.unsafe<{ id: string }>(sql, params),
          );
          expect(levels.map(({ length }) => length)).toEqual([498, 2]);
          const leaf = yield* planning.subtree(ids.org, ids.standalone, false);
          expect(leaf.map(({ id }) => id)).toEqual([ids.standalone]);
          yield* tx
            .update(sqlite.issues)
            .set({ parentId: ids.standalone })
            .where(eq(sqlite.issues.id, ids.standalone));
          const cyclic = yield* planning.subtree(ids.org, ids.standalone, false);
          expect(cyclic.map(({ id }) => id)).toEqual([ids.standalone]);
        }),
      );
    }),
  ));

test.skipIf(!testDatabase)(
  "a subtree move does not wait on an unrelated issue",
  async () => {
    const database = await isolatedDatabase("move_subtree_lock");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* Database;
          yield* seedPostgres(db);
          const statements: { sql: string; params: unknown[] }[] = [];
          const logged = yield* PgDrizzle.make().pipe(
            Effect.provide(
              PgDrizzle.EffectLogger.layerFromDrizzle({
                logQuery: (sql, params) => statements.push({ sql, params }),
              }),
            ),
            Effect.provide(PgDrizzle.DefaultServices),
          );
          const leaf = id(11155);
          yield* Effect.promise(async () => {
            await database.client.query(
              `insert into issues (
                 id, organisation_id, project_id, state_id, created_by_id, number, identifier,
                 title, summary, parent_id
               )
               select ('00000000-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid,
                 $1, $2, $3, $4, n, 'SRC-' || n, 'Fixture issue', 'Plan fixture.',
                 case when n < 7000 then $5::uuid when n < 7050 then $6::uuid end
               from generate_series(1000, 11155) n order by n`,
              [ids.org, ids.src, ids.srcBacklog, ids.member, ids.standalone, id(1000)],
            );
            await database.client.query("analyze issues");
          });
          for (const root of [ids.standalone, leaf]) {
            const busy = root === ids.standalone;
            statements.length = 0;
            const subtree = yield* movePlanningPostgres(logged).subtree(ids.org, root, true);
            if (busy) expect(subtree).toHaveLength(501);
            else expect(subtree.map(({ id }) => id)).toEqual([leaf]);
            expect(statements).toHaveLength(1);
            const query = statements.at(-1)!;
            const explained = yield* Effect.promise(() =>
              database.client.query<{ "QUERY PLAN": string }>(
                `explain (analyze, buffers) ${query.sql}`,
                query.params,
              ),
            );
            const plan = explained.rows.map((row) => row["QUERY PLAN"]).join("\n");
            expect(plan).toMatch(
              /Index Scan using \S+ on issues\b[^\n]*\n[^\n]*Index Cond: .*\bid = ANY /,
            );
            if (busy) {
              expect(plan).toMatch(/Limit[^\n]*actual [^\n]*rows=500(?:\.00)? loops=1\)/);
              expect(plan).toMatch(
                /Index (?:Only )?Scan using issues_parent_order_idx on issues\b[^\n]*rows=500(?:\.00)? loops=1\)[^\n]*\n[^\n]*Index Cond: .*parent_id = subtree\.id/,
              );
            }
          }
          yield* db.execute("set lock_timeout = '2s'", "objects");
          const [row] = yield* db
            .select()
            .from(postgres.users)
            .where(eq(postgres.users.id, ids.member));
          const member: Member = { ...row!, source: "rest" };
          const before = yield* previewMove(member, ids.root, toDst);
          const holdUnrelated = Effect.acquireRelease(
            Effect.promise(async () => {
              await database.client.query("begin");
              await database.client.query("select id from issues where id = $1 for update", [
                ids.standalone,
              ]);
            }),
            () => Effect.promise(() => database.client.query("rollback")),
          );
          const moved = yield* Effect.scoped(
            Effect.andThen(
              holdUnrelated,
              moveIssue(member, ids.root, { ...toDst, token: before.token }),
            ),
          );
          expect(moved.moved.map(({ id }) => id)).toEqual([ids.root, ids.child]);
        }).pipe(Effect.provide(databaseLayer(database.url, 1))),
      );
    } finally {
      await database.drop();
    }
  },
  30_000,
);
