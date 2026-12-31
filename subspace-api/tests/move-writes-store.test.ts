import { insertIssueDocumentsPostgres, insertIssueDocumentsSqlite } from "./issue-document-fixture";
import { describe, expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import * as SqliteDrizzle from "drizzle-orm/effect-sqlite-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun/SqliteClient";
import { Effect } from "effect";
import { listAudit } from "../src/audit";
import { addCycleIssues } from "../src/cycles";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase, type SelectedDatabaseValue } from "../src/db/selected";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import { createIssue, editIssue, getIssue, issueTimeline } from "../src/issues";
import { moveIssue, previewMove } from "../src/moves";
import { encodeInboxCursor } from "../src/paging";
import * as postgres from "../src/schema";
import { add as addTodos, reorder } from "../src/todos";
import {
  type IssueActivityPublisher,
  sqliteIssueActivity,
} from "../src/stores/issue-activity/sqlite";
import { AuditReader } from "../src/stores/audit/contract";
import { sqliteAuditStore } from "../src/stores/audit/sqlite";
import { previewMoveSqlite } from "../src/stores/move-planning/sqlite";
import type { MoveRequest } from "../src/stores/move-writes/policy";
import { moveIssueSqlite } from "../src/stores/move-writes/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase, withSqlite } from "./local-sqlite";

// One move fixture, seeded into a migrated SQLite file and a migrated PostgreSQL database. Each
// scenario gets a fresh database, so the same writes can be compared across the two engines.

type Outcome<A> = { readonly value: A } | { readonly error: unknown };
type Preview = { readonly token: string };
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
  readonly advanceDestinationCounter: () => Promise<void>;
  readonly blockDestinationIdentifier: () => Promise<void>;
  readonly requireDestinationApproval: () => Promise<void>;
  readonly events: readonly string[];
  readonly close: () => Promise<void>;
};

const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const ids = {
  org: id(1),
  member: id(3),
  src: id(10),
  dst: id(11),
  srcBacklog: id(20),
  dstBacklog: id(21),
  root: id(30),
  child: id(31),
  standalone: id(32),
  blocker: id(33),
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

function seedRows() {
  const project = (fields: { id: string; key: string; name: string; nextIssueNumber: number }) => ({
    organisationId: ids.org,
    leadId: ids.member,
    createdByUserId: ids.member,
    defaultStateId: fields.id === ids.src ? ids.srcBacklog : ids.dstBacklog,
    version: 1,
    estimateScale: "notUsed" as const,
    ...fields,
  });
  const state = (fields: { id: string; projectId: string; name: string }) => ({
    organisationId: ids.org,
    type: "backlog" as const,
    position: 0,
    ...fields,
  });
  const issue = (fields: {
    id: string;
    projectId: string;
    stateId: string;
    identifier: string;
    number: number;
    version?: number;
    parentId?: string;
  }) => ({
    organisationId: ids.org,
    createdById: ids.member,
    version: 1,
    ...fields,
    title: `Issue ${fields.identifier}`,
    summary: `Summary ${fields.identifier}`,
  });
  return {
    organisations: [{ id: ids.org, provider: "dev" as const, externalId: ids.org }],
    users: [
      {
        id: ids.member,
        organisationId: ids.org,
        subject: "alex@example.com",
        displayName: "Alex Example",
      },
    ],
    projects: [
      project({ id: ids.src, key: "SRC", name: "Source", nextIssueNumber: 4 }),
      project({ id: ids.dst, key: "DST", name: "Destination", nextIssueNumber: 5 }),
    ],
    states: [
      state({ id: ids.srcBacklog, projectId: ids.src, name: "Backlog" }),
      state({ id: ids.dstBacklog, projectId: ids.dst, name: "Queued" }),
    ],
    issues: [
      issue({
        id: ids.root,
        projectId: ids.src,
        stateId: ids.srcBacklog,
        identifier: "SRC-1",
        number: 1,
        version: 3,
      }),
      issue({
        id: ids.child,
        projectId: ids.src,
        stateId: ids.srcBacklog,
        identifier: "SRC-2",
        number: 2,
        parentId: ids.root,
      }),
      issue({
        id: ids.standalone,
        projectId: ids.src,
        stateId: ids.srcBacklog,
        identifier: "SRC-3",
        number: 3,
      }),
      issue({
        id: ids.blocker,
        projectId: ids.dst,
        stateId: ids.dstBacklog,
        identifier: "DST-9",
        number: 9,
      }),
    ],
  };
}

const expectedMoved: Moved[] = [
  {
    id: ids.root,
    version: 3,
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
    version: 1,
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

function seedSqlite(db: SqliteDatabase) {
  return db.transaction((tx) =>
    Effect.gen(function* () {
      const rows = seedRows();
      yield* tx.insert(sqlite.organisations).values(rows.organisations);
      yield* tx.insert(sqlite.users).values(rows.users);
      yield* tx.insert(sqlite.projects).values(rows.projects);
      yield* tx
        .insert(sqlite.states)
        .values(rows.states.map((state) => ({ ...state, ...workflowStateNameValues(state) })));
      yield* tx
        .insert(sqlite.issues)
        .values(rows.issues.map((issue) => ({ ...issue, ...issueTextValues(issue) })));
    }),
  );
}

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
    advanceDestinationCounter: () =>
      run((db) =>
        db
          .update(sqlite.projects)
          .set({ nextIssueNumber: 6 })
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

function seedPostgres(db: (typeof Database)["Service"]) {
  const rows = seedRows();
  return db.transaction((tx) =>
    Effect.gen(function* () {
      yield* tx.insert(postgres.organisations).values(rows.organisations);
      yield* tx.insert(postgres.users).values(rows.users);
      yield* tx.insert(postgres.projects).values(rows.projects);
      yield* tx.insert(postgres.states).values(rows.states);
      yield* tx.insert(postgres.issues).values(rows.issues);
    }),
  );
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
    advanceDestinationCounter: () =>
      run(
        Effect.flatMap(Database, (db) =>
          db
            .update(postgres.projects)
            .set({ nextIssueNumber: 6 })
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

  test("a stale plan is refused before any row changes", () =>
    withBackend(async (b) => {
      const token = await preview(b, ids.root, toDst);
      const before = await b.state();
      await b.advanceDestinationCounter();
      const result = await b.write(ids.root, { ...toDst, token });
      expect(result).toEqual({
        error: expect.objectContaining({ status: 409, detail: staleDetail }),
      });
      const state = await b.state();
      expect(state.issues).toEqual(before.issues);
      expect(state.aliases).toEqual([]);
      expect(state.nextIssueNumber).toEqual({ SRC: 4, DST: 6 });
      expect(state.movedActivity).toBe(0);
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
      const pairs = b.events
        .map((payload) => JSON.parse(payload) as { projectKey: string; identifier: string })
        .map(({ projectKey, identifier }) => `${projectKey} ${identifier}`)
        .sort();
      expect(pairs).toEqual(["DST DST-5", "DST DST-6", "SRC DST-5", "SRC DST-6"]);
    } finally {
      await b.close();
    }
  });
});

describe.skipIf(!testDatabase)("the PostgreSQL move write", () => {
  scenarios(openPostgresBackend);
});

test.skipIf(!testDatabase)(
  "a subtree move does not wait on an unrelated issue",
  async () => {
    const database = await isolatedDatabase("move_subtree_lock");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* Database;
          yield* seedPostgres(db);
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

const cycle = {
  organisationId: ids.org,
  projectId: ids.src,
  id: id(80),
  number: 1,
  state: "upcoming" as const,
  startDate: "2026-01-05",
  endDate: "2026-01-11",
};
const alias = { organisationId: ids.org, identifier: "OLD-2", issueId: ids.child };

function checkWriteStatements(
  member: Member,
  selected: SelectedDatabaseValue,
  statements: string[],
  published: readonly string[] = [],
) {
  return Effect.gen(function* () {
    const run = Effect.fnUntraced(function* <A, E>(effect: Effect.Effect<A, E, SelectedDatabase>) {
      statements.length = 0;
      const result = yield* Effect.provideService(effect, SelectedDatabase, selected);
      return { result, queries: [...statements] };
    });
    const input = {
      projectId: ids.src,
      title: "Work item",
      summary: "A fixture issue.",
      type: "issue" as const,
    };
    const created = yield* run(createIssue(member, input));
    const child = yield* run(createIssue(member, { ...input, parentId: ids.root }));
    const edited = yield* run(
      editIssue(member, child.result.id, {
        version: child.result.version,
        title: "Updated work item",
      }),
    );
    const enrolledIds = [ids.child, ids.standalone, created.result.id, child.result.id];
    const beforeEnrolment = published.length;
    const enrolled = yield* run(
      addCycleIssues(member, cycle.id, [
        "old-2",
        ids.standalone,
        created.result.identifier,
        child.result.id,
      ]),
    );
    const cycleEvents = published.slice(beforeEnrolment);
    const added = yield* run(
      addTodos(member, child.result.id, {
        items: ["One", "Two", "Three", "Four"].map((text) => ({ text })),
      }),
    );
    const reordered = yield* run(
      reorder(member, child.result.id, added.result.items.map(({ id }) => id).reverse()),
    );

    const count = (queries: readonly string[], pattern: RegExp) =>
      queries.filter((sql) => pattern.test(sql)).length;
    // The edit loads the issue and checks its parent once, so older trackers can still recover.
    expect(count(edited.queries, /^select .* from "issues" where/i)).toBe(2);
    expect(enrolled.result.added).toBe(4);
    expect(count(enrolled.queries, /^update "issues"/i)).toBe(1);
    expect(count(enrolled.queries, /^insert into "issue_activity"/i)).toBe(1);
    expect(count(enrolled.queries, /from "issue_identifier_aliases"/i)).toBe(1);
    expect(count(added.queries, /update "issues"/i)).toBe(1);
    expect(count(added.queries, /^insert into "issue_activity"/i)).toBe(1);
    expect(reordered.result.items.map(({ text }) => text)).toEqual(["Four", "Three", "Two", "One"]);
    expect(count(reordered.queries, /update "issue_todos"/i)).toBe(2);
    return { enrolledIds, cycleEvents };
  });
}

function checkCycleActivity(
  enrolledIds: string[],
  activityRows: readonly {
    id: string;
    issueId: string;
    kind: string;
    data: Record<string, unknown>;
  }[],
  auditRows: readonly {
    id: string;
    entityId: string | null;
    action: string;
    changes: Record<string, unknown>;
  }[],
) {
  const activities = activityRows.filter(({ data }) => data.cycleId === cycle.id);
  expect(activities.map(({ issueId }) => issueId).sort()).toEqual(enrolledIds.toSorted());
  for (const { kind, data } of activities) {
    expect(kind).toBe("issue.changed");
    expect(data).toMatchObject({ fields: ["cycleId"], previousCycleId: null, cycleId: cycle.id });
  }
  const audits = auditRows.filter(({ changes }) => changes.cycleId === cycle.id);
  expect(
    audits.map(({ id, entityId, action, changes }) => ({ id, entityId, action, changes })),
  ).toEqual(
    activities.map(({ id, issueId, data }) => ({
      id,
      entityId: issueId,
      action: "issueUpdated",
      changes: data,
    })),
  );
  return activities;
}

test("SQLite batches issue writes and preserves timeline and audit order", () =>
  withSqlite((connection) =>
    Effect.gen(function* () {
      const statements: string[] = [];
      const db = yield* SqliteDrizzle.make().pipe(
        Effect.provide(
          SqliteDrizzle.EffectLogger.layerFromDrizzle({
            logQuery: (sql) => statements.push(sql),
          }),
        ),
        Effect.provide(SqliteDrizzle.DefaultServices),
        Effect.provideService(SqliteClient, connection.$client),
      );
      yield* seedSqlite(db);
      yield* db.insert(sqlite.cycles).values(cycle);
      yield* db.insert(sqlite.issueAliases).values(alias);
      const [row] = yield* db.select().from(sqlite.users).where(eq(sqlite.users.id, ids.member));
      const published: string[] = [];
      const activity = sqliteIssueActivity(db, (json) =>
        Effect.sync(() => {
          published.push(json);
        }),
      );
      const member: Member = { ...row!, source: "rest" };
      const selected = { backend: "sqlite", ...activity } as const;
      const { enrolledIds, cycleEvents } = yield* checkWriteStatements(
        member,
        selected,
        statements,
        published,
      );
      const activityRows = yield* db
        .select()
        .from(sqlite.issueActivity)
        .orderBy(asc(sqlite.issueActivity.id));
      const audits = yield* db
        .select()
        .from(sqlite.auditLogs)
        .where(eq(sqlite.auditLogs.entityType, "Issue"))
        .orderBy(asc(sqlite.auditLogs.id));
      const activities = checkCycleActivity(enrolledIds, activityRows, audits);
      expect(cycleEvents.map((json) => JSON.parse(json))).toMatchObject(
        activities.map(({ id, issueId }) => ({ auditId: id, issueId, action: "issueUpdated" })),
      );

      const issueId = ids.standalone;
      const run = Effect.provideService(SelectedDatabase, selected);
      statements.length = 0;
      // Exercise two activity insert chunks through the write service in one transaction.
      const added = yield* addTodos(member, issueId, {
        items: Array.from({ length: 72 }, (_, index) => ({ text: `To-do ${index + 1}` })),
      }).pipe(run);
      expect(statements.filter((sql) => /^insert into "issue_activity"/i.test(sql))).toHaveLength(
        2,
      );
      const newestFirst = added.items.map(({ id }) => id).reverse();
      expect(newestFirst).toHaveLength(72);

      // Make both chunks tie so pagination does not depend on clock resolution or execution speed.
      const time = new Date("2099-01-01T00:00:00.000Z");
      yield* db
        .update(sqlite.issueActivity)
        .set({ createdAt: time })
        .where(eq(sqlite.issueActivity.kind, "item.created"));
      yield* db
        .update(sqlite.auditLogs)
        .set({ occurredAt: time })
        .where(eq(sqlite.auditLogs.action, "issueTodoAdded"));

      const timelineScope = { org: member.organisationId, timeline: issueId, kind: "item.created" };
      const timeline = (limit: number, cursor?: string) =>
        issueTimeline(member, issueId, { kind: timelineScope.kind, limit, cursor }).pipe(run);
      const auditFilter = { entityId: issueId, action: ["issueTodoAdded"] };
      const audit = (limit: number, cursor?: string) =>
        listAudit(member, { ...auditFilter, limit, cursor }).pipe(
          Effect.provideService(AuditReader, sqliteAuditStore(db)),
        );

      const first = yield* timeline(2);
      const firstAudit = yield* audit(2);
      expect(first.items.map(({ data }) => data.todoId)).toEqual(newestFirst.slice(0, 2));
      expect(firstAudit.items.map(({ changes }) => changes.todoId)).toEqual(
        newestFirst.slice(0, 2),
      );
      expect(first.nextCursor).not.toBeNull();
      expect(firstAudit.nextCursor).not.toBeNull();
      const rest = yield* timeline(100, first.nextCursor ?? undefined);
      const restAudit = yield* audit(100, firstAudit.nextCursor ?? undefined);
      expect(rest.items.map(({ data }) => data.todoId)).toEqual(newestFirst.slice(2));
      expect(restAudit.items.map(({ changes }) => changes.todoId)).toEqual(newestFirst.slice(2));
      expect(rest.nextCursor).toBeNull();
      expect(restAudit.nextCursor).toBeNull();
      expect([...firstAudit.items, ...restAudit.items].map(({ id }) => id)).toEqual(
        [...first.items, ...rest.items].map(({ id }) => id),
      );
      expect((yield* getIssue(member, issueId).pipe(run)).lastActivity).toMatchObject({
        kind: "item.created",
        id: first.items[0]?.id,
        data: { todoId: newestFirst[0] },
      });

      // This row could anchor the old ascending-ID page over the same tied timestamp.
      const anchor = { createdAt: time, id: rest.items.at(-2)!.id };
      const legacyTimeline = encodeInboxCursor(timelineScope, anchor);
      const legacyAudit = encodeInboxCursor(
        { org: member.organisationId, member: member.id, ...auditFilter },
        anchor,
      );
      expect((yield* timeline(2, legacyTimeline)).items.map(({ data }) => data.todoId)).toEqual(
        newestFirst.slice(-1),
      );
      expect((yield* audit(2, legacyAudit)).items.map(({ changes }) => changes.todoId)).toEqual(
        newestFirst.slice(-1),
      );
    }),
  ));

test.skipIf(!testDatabase)(
  "PostgreSQL batches issue writes and checks each parent once on title edits",
  async () => {
    const database = await isolatedDatabase("issue_write_statements");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const statements: string[] = [];
          const db = yield* PgDrizzle.make().pipe(
            Effect.provide(
              PgDrizzle.EffectLogger.layerFromDrizzle({
                logQuery: (sql) => statements.push(sql),
              }),
            ),
            Effect.provide(PgDrizzle.DefaultServices),
          );
          yield* seedPostgres(db);
          yield* db.insert(postgres.cycles).values(cycle);
          yield* db.insert(postgres.issueAliases).values(alias);
          const [row] = yield* db
            .select()
            .from(postgres.users)
            .where(eq(postgres.users.id, ids.member));
          const { enrolledIds } = yield* checkWriteStatements(
            { ...row!, source: "rest" },
            { backend: "postgres", db },
            statements,
          );
          const activities = yield* db
            .select()
            .from(postgres.issueActivity)
            .orderBy(asc(postgres.issueActivity.id));
          const audits = yield* db
            .select()
            .from(postgres.auditLogs)
            .where(eq(postgres.auditLogs.entityType, "Issue"))
            .orderBy(asc(postgres.auditLogs.id));
          checkCycleActivity(enrolledIds, activities, audits);
        }).pipe(Effect.provide(databaseLayer(database.url, 1))),
      );
    } finally {
      await database.drop();
    }
  },
  30_000,
);
