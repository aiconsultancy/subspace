import { insertIssueDocumentsPostgres, insertIssueDocumentsSqlite } from "./issue-document-fixture";
import { describe, expect, test } from "bun:test";
import { and, asc, eq, sql } from "drizzle-orm";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import * as SqliteDrizzle from "drizzle-orm/effect-sqlite-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun/SqliteClient";
import { Effect, Layer, Redacted } from "effect";
import { ConnectionError, SqlError, StatementTimeoutError } from "effect/sql/SqlError";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase, type SelectedDatabaseValue } from "../src/db/selected";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import { GithubIntegration } from "../src/github";
import { createIssue, editIssue, getIssue, listIssues } from "../src/issues";
import { mcpTools } from "../src/mcp-tools";
import { handleDb } from "../src/middleware";
import { Storage, storage } from "../src/storage";
import { AuditReader } from "../src/stores/audit/contract";
import { postgresAuditStore } from "../src/stores/audit/postgres";
import { sqliteAuditStore } from "../src/stores/audit/sqlite";
import { FleetReads } from "../src/stores/fleet-reads/queries";
import { Notifications } from "../src/stores/notifications/contract";
import { moveIssue, previewMove } from "../src/moves";
import * as postgres from "../src/schema";
import {
  type IssueActivityPublisher,
  sqliteIssueActivity,
} from "../src/stores/issue-activity/sqlite";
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
  duplicateState: id(34),
  initialLabel: id(35),
  laterLabel: id(36),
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

type ReplyIntervention = (
  afterCommit: Effect.Effect<unknown, SqlError>,
  afterFirstRead?: Effect.Effect<unknown, SqlError>,
) => SelectedDatabaseValue;

const issueInput = {
  projectId: ids.src,
  title: "Work item",
  summary: "A fixture issue.",
  type: "issue" as const,
};

const replyLabels = [
  { id: ids.initialLabel, organisationId: ids.org, name: "Initial", color: "#112233" },
  { id: ids.laterLabel, organisationId: ids.org, name: "Later", color: "#445566" },
];
const duplicateState = {
  id: ids.duplicateState,
  organisationId: ids.org,
  projectId: ids.src,
  type: "duplicate" as const,
  name: "Duplicate",
  position: 1,
};
const replyTime = new Date("2090-01-01T00:00:00.000Z");

function checkWriteStatements(
  member: Member,
  intervene: ReplyIntervention,
  queries: { sql: string; writing: boolean }[],
  expected: number[],
) {
  return Effect.gen(function* () {
    const observed = Effect.provideService(SelectedDatabase, intervene(Effect.void));
    const writes = [
      createIssue(member, issueInput),
      createIssue(member, { ...issueInput, parentId: ids.root }),
      editIssue(member, "SRC-5", { version: 1, title: "Updated work item" }),
    ];
    const counts = yield* Effect.forEach(writes, (write) =>
      Effect.gen(function* () {
        queries.length = 0;
        yield* write.pipe(observed);
        const todoReads = queries.filter(({ sql }) => /from "issue_todos"/i.test(sql));
        expect(todoReads.length).toBeGreaterThan(0);
        expect(todoReads.every(({ writing }) => !writing)).toBe(true);
        return queries.filter(({ writing }) => writing).length;
      }),
    );
    expect([counts[0], counts[2]]).toEqual(expected);
  });
}

function checkCommittedReplies(
  member: Member,
  normal: SelectedDatabaseValue,
  intervene: ReplyIntervention,
  changes: {
    retimeActivity: Effect.Effect<unknown, SqlError>;
    changeParent: Effect.Effect<unknown, SqlError>;
    renameLabel: Effect.Effect<unknown, SqlError>;
  },
) {
  return Effect.gen(function* () {
    const run = Effect.provideService(SelectedDatabase, normal);
    const child = yield* editIssue(member, ids.child, {
      version: 1,
      title: "First edit",
      labelIds: [ids.initialLabel],
    }).pipe(
      Effect.provideService(
        SelectedDatabase,
        intervene(
          Effect.gen(function* () {
            yield* editIssue(member, ids.child, {
              version: 2,
              title: "Second edit",
              labelIds: [ids.laterLabel],
              relations: { duplicateOf: ids.standalone },
            }).pipe(run, Effect.orDie);
            yield* editIssue(member, ids.root, { version: 3, title: "Parent at reply start" }).pipe(
              run,
              Effect.orDie,
            );
            yield* changes.retimeActivity;
            yield* changes.renameLabel;
          }),
          changes.changeParent,
        ),
      ),
    );
    expect(child).toMatchObject({
      title: "First edit",
      version: 2,
      state: { type: "backlog" },
      labels: [{ id: ids.initialLabel, name: "Renamed" }],
      duplicateOf: null,
      relations: { items: [] },
      parent: { id: ids.root, title: "Parent at reply start" },
      lastActivityAt: replyTime.toISOString(),
      lastActivity: {
        occurredAt: replyTime.toISOString(),
        data: { relatedIssueIds: [ids.standalone] },
      },
    });
    const stale = yield* outcome(
      editIssue(member, ids.child, { version: child.version, title: "Stale edit" }).pipe(run),
    );
    expect(stale).toMatchObject({ error: { status: 409, currentVersion: 3 } });

    const duplicate = yield* editIssue(member, ids.child, {
      version: 3,
      title: "Saved duplicate",
    }).pipe(
      Effect.provideService(
        SelectedDatabase,
        intervene(
          editIssue(member, ids.child, { version: 4, relations: { duplicateOf: null } }).pipe(
            run,
            Effect.orDie,
          ),
        ),
      ),
    );
    expect(duplicate).toMatchObject({
      title: "Saved duplicate",
      version: 4,
      state: { type: "duplicate" },
      duplicateOf: { id: ids.standalone },
      relations: { items: [{ id: ids.standalone, kind: "duplicateOf" }] },
    });
    expect(yield* getIssue(member, ids.child).pipe(run)).toMatchObject({
      version: 5,
      labels: [{ id: ids.laterLabel }],
      duplicateOf: null,
    });

    const destination = { ...toDst, version: 5 };
    const plan = yield* previewMove(member, ids.root, destination).pipe(run);
    const move = yield* moveIssue(member, ids.root, { ...destination, token: plan.token }).pipe(
      Effect.provideService(
        SelectedDatabase,
        intervene(
          editIssue(member, ids.root, { version: 6, title: "Later destination edit" }).pipe(
            run,
            Effect.orDie,
          ),
        ),
      ),
    );
    expect(move.issue).toMatchObject({
      projectId: ids.dst,
      identifier: "DST-5",
      version: 6,
      title: "Parent after reply start",
    });
  });
}

function checkFailedReplies(
  member: Member,
  normal: SelectedDatabaseValue,
  intervene: ReplyIntervention,
  setActive: (active: boolean) => Effect.Effect<unknown, SqlError>,
) {
  return Effect.gen(function* () {
    const run = Effect.provideService(SelectedDatabase, normal);
    const databaseError = Effect.fail(
      new SqlError({
        reason: new ConnectionError({ cause: new Error("Reply connection failed") }),
      }),
    );
    const timeout = Effect.fail(
      new SqlError({
        reason: new StatementTimeoutError({ cause: new Error("Reply timed out") }),
      }),
    );
    const mcpSupport = Layer.mergeAll(
      Layer.mock(FleetReads, {}),
      Layer.succeed(GithubIntegration, { client: null, secret: Redacted.make("") }),
      Layer.succeed(Storage, storage({ STORAGE_DRIVER: "local", STORAGE_PATH: "/tmp" })),
      Layer.succeed(
        AuditReader,
        normal.backend === "postgres" ? postgresAuditStore(normal.db) : sqliteAuditStore(normal.db),
      ),
      Layer.mock(Notifications, {}),
    );
    const key = crypto.randomUUID();
    const keyedInput = { ...issueInput, title: "Keyed issue" };
    const writes: {
      identifier: string;
      title: string;
      version: number;
      fault: Effect.Effect<never, SqlError>;
      write: Effect.Effect<unknown, unknown, SelectedDatabase>;
    }[] = [
      {
        identifier: "SRC-6",
        title: issueInput.title,
        version: 1,
        fault: databaseError,
        write: createIssue(member, issueInput),
      },
      {
        identifier: "SRC-7",
        title: keyedInput.title,
        version: 1,
        fault: timeout,
        write: createIssue(member, keyedInput, key),
      },
      {
        identifier: "DST-9",
        title: "Committed despite read failure",
        version: 2,
        fault: databaseError,
        write: editIssue(member, ids.blocker, {
          version: 1,
          title: "Committed despite read failure",
        }),
      },
      {
        identifier: "DST-9",
        title: "Committed through MCP",
        version: 3,
        fault: databaseError,
        write: mcpTools.subspace_update_issue
          .call(
            { ...member, source: "mcp" },
            {
              issue: "DST-9",
              changes: { version: 2, title: "Committed through MCP" },
            },
          )
          .pipe(Effect.provide(mcpSupport)),
      },
    ];
    for (const { identifier, title, version, fault, write } of writes) {
      const failed = yield* outcome(
        handleDb(write).pipe(
          Effect.provideService(SelectedDatabase, intervene(Effect.void, fault)),
        ),
      );
      expect(failed).toMatchObject({
        error: {
          type: "urn:subspace:problem:saved-not-read",
          status: 500,
          detail: `${identifier} was saved, but it could not be read back. Open it instead of sending this again.`,
        },
      });
      const saved = yield* getIssue(member, identifier).pipe(run);
      expect(saved).toMatchObject({ identifier, title, version });
      if (identifier === "SRC-7") {
        const replay = yield* createIssue(member, keyedInput, key).pipe(run);
        expect(replay).toMatchObject({ id: saved.id, identifier, version });
        const matches = yield* listIssues(member, { q: keyedInput.title }).pipe(run);
        expect(matches.items.map(({ id }) => id)).toEqual([saved.id]);
      }
    }

    const refused = yield* outcome(
      handleDb(
        editIssue(member, ids.standalone, {
          version: 1,
          title: "Edited before access was lost",
        }),
      ).pipe(Effect.provideService(SelectedDatabase, intervene(setActive(false)))),
    );
    expect(refused).toMatchObject({ error: { type: "about:blank", status: 403 } });
    yield* setActive(true);
    expect(yield* getIssue(member, ids.standalone).pipe(run)).toMatchObject({
      title: "Edited before access was lost",
      version: 2,
    });
  });
}

test("SQLite keeps the saved fields and reads replies in a separate snapshot", () =>
  withSqlite((connection, path) =>
    Effect.gen(function* () {
      const queries: { sql: string; writing: boolean }[] = [];
      let writing = false;
      const db = yield* SqliteDrizzle.make().pipe(
        Effect.provide(
          SqliteDrizzle.EffectLogger.layerFromDrizzle({
            logQuery: (sql) => queries.push({ sql, writing }),
          }),
        ),
        Effect.provide(SqliteDrizzle.DefaultServices),
        Effect.provideService(SqliteClient, connection.$client),
      );
      yield* seedSqlite(db);
      yield* db.insert(sqlite.labels).values(replyLabels);
      yield* db
        .insert(sqlite.states)
        .values({ ...duplicateState, ...workflowStateNameValues(duplicateState) });
      const other = yield* openSqlite(path);
      const [row] = yield* db.select().from(sqlite.users).where(eq(sqlite.users.id, ids.member));
      const member: Member = { ...row!, source: "rest" };
      const normal = {
        backend: "sqlite",
        ...sqliteIssueActivity(other, () => Effect.void),
      } as const;
      const activity = sqliteIssueActivity(db, () => Effect.void);
      const intervene: ReplyIntervention = (afterCommit, afterFirstRead = Effect.void) => {
        const observed: SqliteDatabase = Object.create(db);
        observed.transaction = (work) =>
          afterCommit.pipe(
            Effect.andThen(
              db.transaction((tx) =>
                tx
                  .select({ id: sqlite.issues.id })
                  .from(sqlite.issues)
                  .limit(1)
                  .pipe(Effect.orDie, Effect.andThen(afterFirstRead), Effect.andThen(work(tx))),
              ),
            ),
          );
        return {
          backend: "sqlite",
          ...activity,
          db: observed,
          withIssueActivity: (work) =>
            activity.withIssueActivity((tx, append) =>
              Effect.sync(() => {
                writing = true;
              }).pipe(
                Effect.andThen(work(tx, append)),
                Effect.ensuring(
                  Effect.sync(() => {
                    writing = false;
                  }),
                ),
              ),
            ),
        };
      };
      yield* checkWriteStatements(member, intervene, queries, [16, 17]);
      yield* checkCommittedReplies(member, normal, intervene, {
        retimeActivity: other
          .transaction((tx) =>
            Effect.gen(function* () {
              yield* tx
                .update(sqlite.issueActivity)
                .set({ createdAt: replyTime })
                .where(
                  and(
                    eq(sqlite.issueActivity.issueId, ids.child),
                    sql`${sqlite.issueActivity.data}->>'relatedIssueIds' is not null`,
                  ),
                );
              yield* tx
                .update(sqlite.issues)
                .set({ lastActivityAt: replyTime })
                .where(eq(sqlite.issues.id, ids.child));
            }),
          )
          .pipe(Effect.orDie),
        changeParent: other
          .update(sqlite.issues)
          .set({ title: "Parent after reply start", version: 5 })
          .where(eq(sqlite.issues.id, ids.root))
          .pipe(Effect.orDie),
        renameLabel: other
          .update(sqlite.labels)
          .set({ name: "Renamed" })
          .where(eq(sqlite.labels.id, ids.initialLabel))
          .pipe(Effect.orDie),
      });
      yield* checkFailedReplies(member, normal, intervene, (active) =>
        other
          .update(sqlite.users)
          .set({ active })
          .where(eq(sqlite.users.id, ids.member))
          .pipe(Effect.orDie),
      );
    }),
  ));

test.skipIf(!testDatabase)(
  "PostgreSQL keeps the saved fields and reads replies after releasing the lock",
  async () => {
    const database = await isolatedDatabase("issue_write_reply");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const queries: { sql: string; writing: boolean }[] = [];
          let writing = false;
          const db = yield* PgDrizzle.make().pipe(
            Effect.provide(
              PgDrizzle.EffectLogger.layerFromDrizzle({
                logQuery: (sql) => queries.push({ sql, writing }),
              }),
            ),
            Effect.provide(PgDrizzle.DefaultServices),
          );
          yield* seedPostgres(db);
          yield* db.insert(postgres.labels).values(replyLabels);
          yield* db.insert(postgres.states).values(duplicateState);
          const [row] = yield* db
            .select()
            .from(postgres.users)
            .where(eq(postgres.users.id, ids.member));
          const member: Member = { ...row!, source: "rest" };
          const normal = { backend: "postgres", db } as const;
          const checkLock = Effect.promise(() =>
            database.client.query("select id from organisations where id = $1 for update nowait", [
              ids.org,
            ]),
          );
          const intervene: ReplyIntervention = (afterCommit, afterFirstRead = Effect.void) => {
            const observed: typeof db = Object.create(db);
            observed.transaction = (work, config) =>
              config?.accessMode === "read only"
                ? checkLock.pipe(
                    Effect.andThen(afterCommit),
                    Effect.andThen(
                      db.transaction(
                        (tx) =>
                          tx
                            .select({ id: postgres.issues.id })
                            .from(postgres.issues)
                            .limit(1)
                            .pipe(
                              Effect.orDie,
                              Effect.andThen(afterFirstRead),
                              Effect.andThen(work(tx)),
                            ),
                        config,
                      ),
                    ),
                  )
                : db.transaction(
                    (tx) =>
                      Effect.sync(() => {
                        writing = true;
                      }).pipe(
                        Effect.andThen(work(tx)),
                        Effect.ensuring(
                          Effect.sync(() => {
                            writing = false;
                          }),
                        ),
                      ),
                    config,
                  );
            return { backend: "postgres", db: observed };
          };
          yield* checkWriteStatements(member, intervene, queries, [11, 13]);
          yield* checkCommittedReplies(member, normal, intervene, {
            retimeActivity: db
              .transaction((tx) =>
                Effect.gen(function* () {
                  yield* tx
                    .update(postgres.issueActivity)
                    .set({ createdAt: replyTime })
                    .where(
                      and(
                        eq(postgres.issueActivity.issueId, ids.child),
                        sql`${postgres.issueActivity.data}->>'relatedIssueIds' is not null`,
                      ),
                    );
                  yield* tx
                    .update(postgres.issues)
                    .set({ lastActivityAt: replyTime })
                    .where(eq(postgres.issues.id, ids.child));
                }),
              )
              .pipe(Effect.orDie),
            changeParent: Effect.promise(() =>
              database.client.query("update issues set title = $1, version = 5 where id = $2", [
                "Parent after reply start",
                ids.root,
              ]),
            ),
            renameLabel: db
              .update(postgres.labels)
              .set({ name: "Renamed" })
              .where(eq(postgres.labels.id, ids.initialLabel))
              .pipe(Effect.orDie),
          });
          yield* checkFailedReplies(member, normal, intervene, (active) =>
            db
              .update(postgres.users)
              .set({ active })
              .where(eq(postgres.users.id, ids.member))
              .pipe(Effect.orDie),
          );
        }).pipe(Effect.provide(databaseLayer(database.url, 1))),
      );
    } finally {
      await database.drop();
    }
  },
  30_000,
);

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
