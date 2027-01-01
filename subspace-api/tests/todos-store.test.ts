import { Database as SqliteReader } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect, Exit, Scope } from "effect";
import { Client } from "pg";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import * as postgres from "../src/schema";
import {
  type IssueActivityPublisher,
  sqliteIssueActivity,
} from "../src/stores/issue-activity/sqlite";
import { addTodos } from "../src/stores/todos/policy";
import { sqliteTodoStore } from "../src/stores/todos/sqlite";
import { add, edit, list, reorder } from "../src/todos";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

type PostgresRoot = Awaited<ReturnType<typeof isolatedDatabase>>;

type Todo = {
  readonly id: string;
  readonly text: string;
  readonly position: number;
  readonly version: number;
  readonly done: boolean;
  readonly createdBy: { readonly userId: string };
  readonly updatedBy: { readonly userId: string } | null;
  readonly doneBy: { readonly userId: string } | null;
};
type Page = { readonly items: readonly Todo[]; readonly nextCursor: null };
type AddInput = { readonly text?: string; readonly items?: readonly { readonly text: string }[] };
type EditInput = { readonly version: number; readonly text?: string; readonly done?: boolean };

/** The transaction-independent operations under test, each run to completion by its harness. */
type Ops = {
  readonly list: (actor: Member, reference: string) => Effect.Effect<Page, unknown>;
  readonly add: (actor: Member, reference: string, input: AddInput) => Effect.Effect<Page, unknown>;
  readonly edit: (
    actor: Member,
    reference: string,
    todoId: string,
    input: EditInput,
    remove?: boolean,
  ) => Effect.Effect<Todo, unknown>;
  readonly reorder: (
    actor: Member,
    reference: string,
    todoIds: readonly string[],
  ) => Effect.Effect<Page, unknown>;
};

type Fixture = {
  readonly org: string;
  readonly otherOrg: string;
  readonly admin: string;
  readonly ordinary: string;
  readonly stranger: string;
  readonly project: string;
  readonly issue: string;
  readonly identifier: string;
};
type IssueState = { readonly lastActivityAt: Date; readonly archivedAt: Date | null };
type Stored = {
  readonly id: string;
  readonly text: string;
  readonly position: number;
  readonly version: number;
  readonly doneAt: Date | null;
  readonly updatedById: string | null;
  readonly doneById: string | null;
};
type Published = { readonly action: string; readonly auditVisible: number | null };

type Harness = {
  readonly fixture: Fixture;
  readonly ops: Ops;
  /** A second connection to the same database, for stale writes from another connection. */
  readonly other: Ops;
  readonly member: (userId: string) => Effect.Effect<Member, unknown>;
  readonly stored: (issue: string) => Effect.Effect<readonly Stored[], unknown>;
  readonly issue: (issue: string) => Effect.Effect<IssueState, unknown>;
  readonly setIssue: (issue: string, values: Partial<IssueState>) => Effect.Effect<void, unknown>;
  readonly setProjectArchived: (archived: boolean) => Effect.Effect<void, unknown>;
  readonly activity: (issue: string) => Effect.Effect<readonly string[], unknown>;
  readonly audits: (issue: string) => Effect.Effect<readonly string[], unknown>;
  readonly failCompletions: () => Effect.Effect<void, unknown>;
  readonly restoreCompletions: () => Effect.Effect<void, unknown>;
  readonly events: (issue: string) => Promise<readonly Published[]>;
  readonly close: () => Promise<void>;
};

const id = () => crypto.randomUUID();
const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(effect);
const refusal = (effect: Effect.Effect<unknown, unknown>) => Effect.runPromise(Effect.flip(effect));
const outcome = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(Effect.exit(effect));
const one = <T>(effect: Effect.Effect<readonly T[], unknown>) =>
  Effect.flatMap(effect, ([row]) =>
    row === undefined ? Effect.die("A row was expected.") : Effect.succeed(row),
  );
const sorted = (values: readonly string[]) => [...values].sort();

function seedSqlite(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const org = id();
    const otherOrg = id();
    const admin = id();
    const ordinary = id();
    const stranger = id();
    const project = id();
    const state = id();
    const issue = id();
    yield* db.insert(sqlite.organisations).values([
      { id: org, provider: "dev", externalId: `todos-${org}` },
      { id: otherOrg, provider: "dev", externalId: `todos-${otherOrg}` },
    ]);
    yield* db.insert(sqlite.users).values([
      {
        id: admin,
        organisationId: org,
        subject: `${admin}@example.com`,
        displayName: "Ada Admin",
        role: "admin",
      },
      {
        id: ordinary,
        organisationId: org,
        subject: `${ordinary}@example.com`,
        displayName: "Bea Member",
      },
      {
        id: stranger,
        organisationId: otherOrg,
        subject: `${stranger}@example.com`,
        displayName: "Sam Stranger",
      },
    ]);
    yield* db.insert(sqlite.projects).values({
      id: project,
      organisationId: org,
      key: "TOD",
      name: "Todo project",
      leadId: admin,
      createdByUserId: admin,
      defaultStateId: state,
    });
    yield* db.insert(sqlite.states).values({
      id: state,
      organisationId: org,
      projectId: project,
      ...workflowStateNameValues({ name: "Todo" }),
      type: "unstarted",
      position: 1,
      isDefault: true,
    });
    yield* db.insert(sqlite.issues).values({
      id: issue,
      organisationId: org,
      projectId: project,
      number: 1,
      identifier: "TOD-1",
      ...issueTextValues({ title: "Plan the work", summary: "Example summary" }),
      stateId: state,
      createdById: admin,
    });
    return {
      org,
      otherOrg,
      admin,
      ordinary,
      stranger,
      project,
      issue,
      identifier: "TOD-1",
    } satisfies Fixture;
  });
}

function seedPostgres(db: (typeof Database)["Service"]) {
  return Effect.gen(function* () {
    const org = id();
    const otherOrg = id();
    const admin = id();
    const ordinary = id();
    const stranger = id();
    const project = id();
    const state = id();
    const issue = id();
    yield* db.insert(postgres.organisations).values([
      { id: org, provider: "dev", externalId: `todos-${org}` },
      { id: otherOrg, provider: "dev", externalId: `todos-${otherOrg}` },
    ]);
    yield* db.insert(postgres.users).values([
      {
        id: admin,
        organisationId: org,
        subject: `${admin}@example.com`,
        displayName: "Ada Admin",
        role: "admin",
      },
      {
        id: ordinary,
        organisationId: org,
        subject: `${ordinary}@example.com`,
        displayName: "Bea Member",
      },
      {
        id: stranger,
        organisationId: otherOrg,
        subject: `${stranger}@example.com`,
        displayName: "Sam Stranger",
      },
    ]);
    yield* db.insert(postgres.projects).values({
      id: project,
      organisationId: org,
      key: "TOD",
      name: "Todo project",
      leadId: admin,
      createdByUserId: admin,
      defaultStateId: state,
    });
    yield* db.insert(postgres.states).values({
      id: state,
      organisationId: org,
      projectId: project,
      name: "Todo",
      type: "unstarted",
      position: 1,
      isDefault: true,
    });
    yield* db.insert(postgres.issues).values({
      id: issue,
      organisationId: org,
      projectId: project,
      number: 1,
      identifier: "TOD-1",
      title: "Plan the work",
      summary: "Example summary",
      stateId: state,
      createdById: admin,
    });
    return {
      org,
      otherOrg,
      admin,
      ordinary,
      stranger,
      project,
      issue,
      identifier: "TOD-1",
    } satisfies Fixture;
  });
}

async function sqliteHarness() {
  const file = await isolatedSqliteDatabase();
  const scope = await Effect.runPromise(Scope.make());
  const open = () =>
    Effect.runPromise(openSqlite(file.path).pipe(Effect.provideService(Scope.Scope, scope)));
  const db = await open();
  const other = await open();
  const fixture = await Effect.runPromise(seedSqlite(db));
  const published: (Published & { readonly issueId: string })[] = [];
  const publish: IssueActivityPublisher = (payload) =>
    Effect.sync(() => {
      const change = JSON.parse(payload) as { issueId: string; action: string };
      const reader = new SqliteReader(file.path, { readonly: true });
      try {
        const row = reader
          .query<{ count: number }, [string]>(
            "SELECT count(*) AS count FROM audit_logs WHERE entity_id = ?",
          )
          .get(change.issueId);
        published.push({
          issueId: change.issueId,
          action: change.action,
          auditVisible: row?.count ?? 0,
        });
      } finally {
        reader.close();
      }
    });
  const opsOn = (conn: SqliteDatabase): Ops => {
    const selected = {
      backend: "sqlite" as const,
      ...sqliteIssueActivity(conn, publish),
    };
    const selectedOn = <A, E>(effect: Effect.Effect<A, E, SelectedDatabase>) =>
      effect.pipe(Effect.provideService(SelectedDatabase, selected));
    return {
      list: (actor, reference) => selectedOn(list(actor, reference)),
      add: (actor, reference, input) => selectedOn(add(actor, reference, input)),
      edit: (actor, reference, todoId, input, remove = false) =>
        selectedOn(edit(actor, reference, todoId, input, remove)),
      reorder: (actor, reference, todoIds) => selectedOn(reorder(actor, reference, todoIds)),
    };
  };
  const harness: Harness & {
    readonly db: SqliteDatabase;
    readonly foreignKeyViolations: () => Promise<number>;
  } = {
    db,
    fixture,
    ops: opsOn(db),
    other: opsOn(other),
    member: (userId) => one(db.select().from(sqlite.users).where(eq(sqlite.users.id, userId))),
    stored: (issueId) =>
      db
        .select({
          id: sqlite.todos.id,
          text: sqlite.todos.text,
          position: sqlite.todos.position,
          version: sqlite.todos.version,
          doneAt: sqlite.todos.doneAt,
          updatedById: sqlite.todos.updatedById,
          doneById: sqlite.todos.doneById,
        })
        .from(sqlite.todos)
        .where(eq(sqlite.todos.issueId, issueId))
        .orderBy(sqlite.todos.position),
    issue: (issueId) =>
      one(
        db
          .select({
            lastActivityAt: sqlite.issues.lastActivityAt,
            archivedAt: sqlite.issues.archivedAt,
          })
          .from(sqlite.issues)
          .where(eq(sqlite.issues.id, issueId)),
      ),
    setIssue: (issueId, values) =>
      db.update(sqlite.issues).set(values).where(eq(sqlite.issues.id, issueId)).pipe(Effect.asVoid),
    setProjectArchived: (archived) =>
      db
        .update(sqlite.projects)
        .set({ archivedAt: archived ? new Date() : null })
        .where(eq(sqlite.projects.id, fixture.project))
        .pipe(Effect.asVoid),
    activity: (issueId) =>
      db
        .select({ kind: sqlite.issueActivity.kind })
        .from(sqlite.issueActivity)
        .where(eq(sqlite.issueActivity.issueId, issueId))
        .pipe(Effect.map((rows) => sorted(rows.map((row) => row.kind)))),
    audits: (issueId) =>
      db
        .select({ action: sqlite.auditLogs.action })
        .from(sqlite.auditLogs)
        .where(eq(sqlite.auditLogs.entityId, issueId))
        .pipe(Effect.map((rows) => sorted(rows.map((row) => row.action)))),
    failCompletions: () =>
      db.$client`CREATE TRIGGER fail_todo_completion BEFORE INSERT ON issue_activity WHEN NEW.kind = 'item.completed' BEGIN SELECT RAISE(ABORT, 'forced failure'); END`.pipe(
        Effect.asVoid,
      ),
    restoreCompletions: () => db.$client`DROP TRIGGER fail_todo_completion`.pipe(Effect.asVoid),
    events: async (issueId) => published.filter((change) => change.issueId === issueId),
    foreignKeyViolations: async () =>
      (await Effect.runPromise(db.$client`PRAGMA foreign_key_check`)).length,
    close: async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await file.drop();
    },
  };
  return harness;
}

type PostgresHarness = Harness;

async function postgresHarness(root: PostgresRoot): Promise<PostgresHarness> {
  const provided = <A, E>(effect: Effect.Effect<A, E, Database | SelectedDatabase>) =>
    Effect.scoped(effect.pipe(Effect.provide(databaseLayer(root.url))));
  const fixture = await Effect.runPromise(provided(Effect.flatMap(Database, seedPostgres)));
  const listener = new Client({ connectionString: root.url });
  await listener.connect();
  await listener.query("LISTEN subspace_issues");
  const notified: (Published & { readonly issueId: string })[] = [];
  listener.on("notification", (message) => {
    if (message.channel !== "subspace_issues" || !message.payload) return;
    const change = JSON.parse(message.payload) as { issueId: string; action: string };
    notified.push({ issueId: change.issueId, action: change.action, auditVisible: null });
  });
  const ops: Ops = {
    list: (actor, reference) => provided(list(actor, reference)),
    add: (actor, reference, input) => provided(add(actor, reference, input)),
    edit: (actor, reference, todoId, input, remove = false) =>
      provided(edit(actor, reference, todoId, input, remove)),
    reorder: (actor, reference, todoIds) => provided(reorder(actor, reference, todoIds)),
  };
  return {
    fixture,
    ops,
    other: ops,
    member: (userId) =>
      provided(
        Effect.flatMap(Database, (db) =>
          one(db.select().from(postgres.users).where(eq(postgres.users.id, userId))),
        ),
      ),
    stored: (issueId) =>
      provided(
        Effect.flatMap(Database, (db) =>
          db
            .select({
              id: postgres.todos.id,
              text: postgres.todos.text,
              position: postgres.todos.position,
              version: postgres.todos.version,
              doneAt: postgres.todos.doneAt,
              updatedById: postgres.todos.updatedById,
              doneById: postgres.todos.doneById,
            })
            .from(postgres.todos)
            .where(eq(postgres.todos.issueId, issueId))
            .orderBy(postgres.todos.position),
        ),
      ),
    issue: (issueId) =>
      provided(
        Effect.flatMap(Database, (db) =>
          one(
            db
              .select({
                lastActivityAt: postgres.issues.lastActivityAt,
                archivedAt: postgres.issues.archivedAt,
              })
              .from(postgres.issues)
              .where(eq(postgres.issues.id, issueId)),
          ),
        ),
      ),
    setIssue: (issueId, values) =>
      provided(
        Effect.flatMap(Database, (db) =>
          db
            .update(postgres.issues)
            .set(values)
            .where(eq(postgres.issues.id, issueId))
            .pipe(Effect.asVoid),
        ),
      ),
    setProjectArchived: (archived) =>
      provided(
        Effect.flatMap(Database, (db) =>
          db
            .update(postgres.projects)
            .set({ archivedAt: archived ? new Date() : null })
            .where(eq(postgres.projects.id, fixture.project))
            .pipe(Effect.asVoid),
        ),
      ),
    activity: (issueId) =>
      provided(
        Effect.flatMap(Database, (db) =>
          db
            .select({ kind: postgres.issueActivity.kind })
            .from(postgres.issueActivity)
            .where(eq(postgres.issueActivity.issueId, issueId))
            .pipe(Effect.map((rows) => sorted(rows.map((row) => row.kind)))),
        ),
      ),
    audits: (issueId) =>
      provided(
        Effect.flatMap(Database, (db) =>
          db
            .select({ action: postgres.auditLogs.action })
            .from(postgres.auditLogs)
            .where(eq(postgres.auditLogs.entityId, issueId))
            .pipe(Effect.map((rows) => sorted(rows.map((row) => row.action)))),
        ),
      ),
    failCompletions: () =>
      Effect.promise(() =>
        root.client.query(`
          CREATE OR REPLACE FUNCTION fail_todo_completion() RETURNS trigger LANGUAGE plpgsql AS
            $$ BEGIN RAISE EXCEPTION 'forced failure'; END $$;
          CREATE TRIGGER fail_todo_completion BEFORE INSERT ON issue_activity
            FOR EACH ROW WHEN (NEW.kind = 'item.completed')
            EXECUTE FUNCTION fail_todo_completion();
        `),
      ).pipe(Effect.asVoid),
    restoreCompletions: () =>
      Effect.promise(() =>
        root.client.query(`
          DROP TRIGGER fail_todo_completion ON issue_activity;
          DROP FUNCTION fail_todo_completion();
        `),
      ).pipe(Effect.asVoid),
    events: async (issueId) => {
      // Notifications arrive after the commit that sent them, on a connection of their own.
      await Bun.sleep(150);
      return notified.filter((change) => change.issueId === issueId);
    },
    close: () => listener.end(),
  };
}

function todoScenarios(open: () => Promise<Harness>) {
  let h: Harness;
  beforeEach(async () => {
    h = await open();
  });
  afterEach(async () => {
    await h.close();
  });

  test("adds single and batch todos at distinct positions, with audit and events", async () => {
    const f = h.fixture;
    const admin = await run(h.member(f.admin));
    await run(h.setIssue(f.issue, { lastActivityAt: new Date(1000) }));
    expect((await run(h.ops.list(admin, f.issue))).items).toEqual([]);

    const single = await run(h.ops.add(admin, f.issue, { text: "First" }));
    expect(single.items).toMatchObject([
      { text: "First", position: 0, version: 1, done: false, createdBy: { userId: f.admin } },
    ]);
    const batch = await run(
      h.ops.add(admin, f.issue, { items: [{ text: "Second" }, { text: "Third" }] }),
    );
    expect(batch.items.map((todo) => todo.position)).toEqual([1, 2]);

    const listed = (await run(h.ops.list(admin, f.issue))).items;
    expect(listed.map((todo) => [todo.text, todo.position])).toEqual([
      ["First", 0],
      ["Second", 1],
      ["Third", 2],
    ]);
    expect(await run(h.audits(f.issue))).toEqual([
      "issueTodoAdded",
      "issueTodoAdded",
      "issueTodoAdded",
    ]);
    expect(await run(h.activity(f.issue))).toEqual([
      "item.created",
      "item.created",
      "item.created",
    ]);
    expect((await run(h.issue(f.issue))).lastActivityAt.getTime()).toBeGreaterThan(1000);
    expect((await h.events(f.issue)).map((event) => event.action)).toEqual([
      "issueTodoCreated",
      "issueTodoCreated",
      "issueTodoCreated",
    ]);
  }, 60_000);

  test("caps an issue at 200 todos and refuses an overflow without writing", async () => {
    const f = h.fixture;
    const admin = await run(h.member(f.admin));
    for (const size of [50, 50, 50, 49]) {
      await run(
        h.ops.add(admin, f.issue, {
          items: Array.from({ length: size }, (_, index) => ({ text: `Item ${index}` })),
        }),
      );
    }
    expect(
      await refusal(h.ops.add(admin, f.issue, { items: [{ text: "Over" }, { text: "Over" }] })),
    ).toMatchObject({ status: 409, detail: "An issue can have at most 200 todos." });
    expect(await run(h.stored(f.issue))).toHaveLength(199);
    expect(await run(h.audits(f.issue))).toHaveLength(199);

    await run(h.ops.add(admin, f.issue, { text: "Last" }));
    expect(await refusal(h.ops.add(admin, f.issue, { text: "Beyond" }))).toMatchObject({
      status: 409,
      detail: "An issue can have at most 200 todos.",
    });
    const stored = await run(h.stored(f.issue));
    expect(stored.map((row) => row.position)).toEqual(
      Array.from({ length: 200 }, (_, index) => index),
    );
    expect(await run(h.audits(f.issue))).toHaveLength(200);
  }, 120_000);

  test("refuses a stale version without changing the todo, its activity or its events", async () => {
    const f = h.fixture;
    const admin = await run(h.member(f.admin));
    const [draft] = (await run(h.ops.add(admin, f.issue, { text: "Draft" }))).items;
    await run(h.ops.edit(admin, f.issue, draft!.id, { version: 1, text: "Revised" }));
    const stored = await run(h.stored(f.issue));
    const activity = await run(h.activity(f.issue));
    const events = (await h.events(f.issue)).length;

    expect(
      await refusal(h.ops.edit(admin, f.issue, draft!.id, { version: 1, text: "Stale" })),
    ).toMatchObject({ status: 409, detail: "The todo version is stale.", currentVersion: 2 });
    expect(await run(h.stored(f.issue))).toEqual(stored);
    expect(await run(h.activity(f.issue))).toEqual(activity);
    expect((await h.events(f.issue)).length).toBe(events);
  }, 60_000);

  test("completes, reopens and removes a todo, each with its own activity and event", async () => {
    const f = h.fixture;
    const admin = await run(h.member(f.admin));
    const ordinary = await run(h.member(f.ordinary));
    const [todo] = (await run(h.ops.add(admin, f.issue, { text: "Ship it" }))).items;
    const completed = await run(
      h.ops.edit(ordinary, f.issue, todo!.id, { version: 1, done: true }),
    );
    expect(completed).toMatchObject({
      done: true,
      version: 2,
      doneBy: { userId: f.ordinary },
      updatedBy: { userId: f.ordinary },
    });
    expect(
      await run(h.ops.edit(ordinary, f.issue, todo!.id, { version: 2, done: true })),
    ).toMatchObject({ version: 2, done: true });
    const reopened = await run(h.ops.edit(admin, f.issue, todo!.id, { version: 2, done: false }));
    expect(reopened).toMatchObject({ done: false, version: 3, doneBy: null });
    const removed = await run(h.ops.edit(admin, f.issue, todo!.id, { version: 3 }, true));
    expect(removed).toMatchObject({ id: todo!.id });
    expect((await run(h.ops.list(admin, f.issue))).items).toEqual([]);
    expect((await h.events(f.issue)).map((event) => event.action)).toEqual([
      "issueTodoCreated",
      "issueTodoCompleted",
      "issueTodoReopened",
      "issueTodoDeleted",
    ]);
    expect(await run(h.activity(f.issue))).toEqual([
      "item.completed",
      "item.created",
      "item.removed",
      "item.reopened",
    ]);
  }, 60_000);

  test("reorders with distinct positions and bumps only the versions of rows that moved", async () => {
    const f = h.fixture;
    const admin = await run(h.member(f.admin));
    const first = (await run(h.ops.add(admin, f.issue, { text: "Alpha" }))).items[0]!;
    const second = (await run(h.ops.add(admin, f.issue, { text: "Beta" }))).items[0]!;
    const third = (await run(h.ops.add(admin, f.issue, { text: "Gamma" }))).items[0]!;

    const moved = await run(h.ops.reorder(admin, f.issue, [second.id, first.id, third.id]));
    expect(
      moved.items.map((todo) => [
        todo.text,
        todo.position,
        todo.version,
        todo.updatedBy?.userId ?? null,
      ]),
    ).toEqual([
      ["Beta", 0, 2, f.admin],
      ["Alpha", 1, 2, f.admin],
      ["Gamma", 2, 1, null],
    ]);
    expect(new Set(moved.items.map((todo) => todo.position)).size).toBe(3);

    const events = (await h.events(f.issue)).length;
    const stored = await run(h.stored(f.issue));
    const unchanged = await run(h.ops.reorder(admin, f.issue, [second.id, first.id, third.id]));
    expect(unchanged.items.map((todo) => todo.version)).toEqual([2, 2, 1]);
    expect((await h.events(f.issue)).length).toBe(events);
    expect(await run(h.stored(f.issue))).toEqual(stored);

    for (const invalid of [
      [second.id, first.id],
      [second.id, second.id, third.id],
      [second.id, first.id, id()],
    ]) {
      expect(await refusal(h.ops.reorder(admin, f.issue, invalid))).toMatchObject({
        status: 400,
        detail: "Supply every todo ID exactly once.",
      });
    }
    expect(await run(h.stored(f.issue))).toEqual(stored);
    expect((await h.events(f.issue)).length).toBe(events);
    expect(await run(h.audits(f.issue))).toContain("issueTodosReordered");
  }, 60_000);

  test("refuses changes to an archived issue or project, writing nothing", async () => {
    const f = h.fixture;
    const admin = await run(h.member(f.admin));
    const [todo] = (await run(h.ops.add(admin, f.issue, { text: "Keep" }))).items;
    const stored = await run(h.stored(f.issue));
    const refusedWhileArchived = async () => {
      expect(await refusal(h.ops.add(admin, f.issue, { text: "Late" }))).toMatchObject({
        status: 409,
        detail: "Unarchive the issue and project before changing todos.",
      });
      expect(
        await refusal(h.ops.edit(admin, f.issue, todo!.id, { version: 1, text: "Late" })),
      ).toMatchObject({ status: 409 });
      expect(await refusal(h.ops.reorder(admin, f.issue, [todo!.id]))).toMatchObject({
        status: 409,
      });
      expect(await run(h.stored(f.issue))).toEqual(stored);
    };

    await run(h.setIssue(f.issue, { archivedAt: new Date() }));
    await refusedWhileArchived();
    await run(h.setIssue(f.issue, { archivedAt: null }));

    await run(h.setProjectArchived(true));
    await refusedWhileArchived();
    await run(h.setProjectArchived(false));

    await run(h.ops.add(admin, f.issue, { text: "Resumed" }));
    expect(await run(h.stored(f.issue))).toHaveLength(2);
  }, 60_000);

  test("a failed completion rolls back its todo update and publishes nothing", async () => {
    const f = h.fixture;
    const admin = await run(h.member(f.admin));
    const [todo] = (await run(h.ops.add(admin, f.issue, { text: "Pending" }))).items;
    await run(h.setIssue(f.issue, { lastActivityAt: new Date(1000) }));
    const before = {
      stored: await run(h.stored(f.issue)),
      issue: await run(h.issue(f.issue)),
      activity: await run(h.activity(f.issue)),
      audits: await run(h.audits(f.issue)),
      events: (await h.events(f.issue)).length,
    };

    await run(h.failCompletions());
    try {
      const exit = await outcome(h.ops.edit(admin, f.issue, todo!.id, { version: 1, done: true }));
      expect(Exit.isFailure(exit)).toBe(true);
    } finally {
      await run(h.restoreCompletions());
    }

    expect(await run(h.stored(f.issue))).toEqual(before.stored);
    expect(await run(h.issue(f.issue))).toEqual(before.issue);
    expect(await run(h.activity(f.issue))).toEqual(before.activity);
    expect(await run(h.audits(f.issue))).toEqual(before.audits);
    expect((await h.events(f.issue)).length).toBe(before.events);
  }, 60_000);

  test("a stale write from another connection is refused with the current version", async () => {
    const f = h.fixture;
    const admin = await run(h.member(f.admin));
    const [todo] = (await run(h.ops.add(admin, f.issue, { text: "Shared" }))).items;
    await run(h.ops.edit(admin, f.issue, todo!.id, { version: 1, text: "First edit" }));

    expect(
      await refusal(h.other.edit(admin, f.issue, todo!.id, { version: 1, text: "Second edit" })),
    ).toMatchObject({ status: 409, currentVersion: 2 });
    const seen = (await run(h.other.list(admin, f.issue))).items;
    expect(seen.map((item) => item.text)).toEqual(["First edit"]);
  }, 60_000);

  test("concurrent edits with one version commit once and refuse the other as stale", async () => {
    const f = h.fixture;
    const admin = await run(h.member(f.admin));
    const [todo] = (await run(h.ops.add(admin, f.issue, { text: "Race" }))).items;

    const results = await run(
      Effect.all(
        [
          Effect.exit(h.ops.edit(admin, f.issue, todo!.id, { version: 1, text: "Alpha" })),
          Effect.exit(h.ops.edit(admin, f.issue, todo!.id, { version: 1, text: "Beta" })),
        ],
        { concurrency: "unbounded" },
      ),
    );
    expect(results.filter(Exit.isSuccess)).toHaveLength(1);
    expect(results.filter(Exit.isFailure)).toHaveLength(1);
    const [stored] = await run(h.stored(f.issue));
    expect(stored).toMatchObject({ version: 2 });
    expect(["Alpha", "Beta"]).toContain(stored!.text);
    expect(
      (await run(h.audits(f.issue))).filter((action) => action === "issueTodoUpdated"),
    ).toHaveLength(1);
  }, 60_000);

  test("concurrent additions race for the last free slot and never exceed 200", async () => {
    const f = h.fixture;
    const admin = await run(h.member(f.admin));
    for (const size of [50, 50, 50, 49]) {
      await run(
        h.ops.add(admin, f.issue, {
          items: Array.from({ length: size }, (_, index) => ({ text: `Item ${index}` })),
        }),
      );
    }
    const results = await run(
      Effect.all(
        Array.from({ length: 3 }, (_, index) =>
          Effect.exit(h.ops.add(admin, f.issue, { text: `Race ${index}` })),
        ),
        { concurrency: "unbounded" },
      ),
    );
    expect(results.filter(Exit.isSuccess)).toHaveLength(1);
    const stored = await run(h.stored(f.issue));
    expect(stored).toHaveLength(200);
    expect(new Set(stored.map((row) => row.position)).size).toBe(200);
  }, 120_000);

  test("concurrent reorders both commit and leave distinct positions", async () => {
    const f = h.fixture;
    const admin = await run(h.member(f.admin));
    const [alpha] = (await run(h.ops.add(admin, f.issue, { text: "Alpha" }))).items;
    const [beta] = (await run(h.ops.add(admin, f.issue, { text: "Beta" }))).items;
    const [gamma] = (await run(h.ops.add(admin, f.issue, { text: "Gamma" }))).items;
    const ids = [alpha!.id, beta!.id, gamma!.id];

    const results = await run(
      Effect.all(
        [
          Effect.exit(h.ops.reorder(admin, f.issue, [ids[2]!, ids[1]!, ids[0]!])),
          Effect.exit(h.ops.reorder(admin, f.issue, [ids[1]!, ids[2]!, ids[0]!])),
        ],
        { concurrency: "unbounded" },
      ),
    );
    expect(results.every(Exit.isSuccess)).toBe(true);
    const stored = await run(h.stored(f.issue));
    expect(stored.map((row) => row.position).sort()).toEqual([0, 1, 2]);
    expect((await run(h.activity(f.issue))).filter((kind) => kind === "item.moved")).toHaveLength(
      2,
    );
  }, 60_000);

  test("accepts uppercase todo IDs and an identifier as the issue reference", async () => {
    const f = h.fixture;
    const admin = await run(h.member(f.admin));
    const [todo] = (await run(h.ops.add(admin, f.identifier, { text: "Case" }))).items;
    const done = await run(
      h.ops.edit(admin, f.identifier.toLowerCase(), todo!.id.toUpperCase(), {
        version: 1,
        done: true,
      }),
    );
    expect(done).toMatchObject({ done: true, version: 2 });
    expect((await run(h.ops.list(admin, f.issue))).items[0]).toMatchObject({ done: true });
  }, 60_000);

  test("refuses another organisation's member without reading or writing", async () => {
    const f = h.fixture;
    const admin = await run(h.member(f.admin));
    const stranger = await run(h.member(f.stranger));
    await run(h.ops.add(admin, f.issue, { text: "Private" }));
    const audits = await run(h.audits(f.issue));

    expect(await refusal(h.ops.list(stranger, f.issue))).toMatchObject({
      status: 404,
      detail: "Issue not found.",
    });
    expect(await refusal(h.ops.add(stranger, f.issue, { text: "Intruder" }))).toMatchObject({
      status: 404,
    });
    expect(await run(h.audits(f.issue))).toEqual(audits);
    expect(await run(h.stored(f.issue))).toHaveLength(1);
  }, 60_000);
}

describe("todos on a migrated SQLite file", () => {
  todoScenarios(sqliteHarness);
});

describe("todos on a migrated SQLite file, beyond the shared scenarios", () => {
  test("publishes each change only after its audit row is visible", async () => {
    const h = await sqliteHarness();
    try {
      const admin = await run(h.member(h.fixture.admin));
      await run(h.ops.add(admin, h.fixture.issue, { items: [{ text: "One" }, { text: "Two" }] }));
      const events = await h.events(h.fixture.issue);
      expect(events).toHaveLength(2);
      expect(events.map((event) => event.auditVisible)).toEqual([2, 2]);
    } finally {
      await h.close();
    }
  });

  test("answers new todos in the order sent, whatever order the insert returns", async () => {
    const h = await sqliteHarness();
    try {
      const admin = await run(h.member(h.fixture.admin));
      const activity = sqliteIssueActivity(h.db, () => Effect.void);
      const page = await run(
        activity.withIssueActivity((tx, append) => {
          const store = sqliteTodoStore(tx, append);
          return addTodos(
            {
              ...store,
              insert: (...args) =>
                store.insert(...args).pipe(Effect.map((rows) => rows.toReversed())),
            },
            admin,
            h.fixture.issue,
            { items: [{ text: "One" }, { text: "Two" }, { text: "Three" }] },
          );
        }),
      );
      expect(page.items.map(({ text }) => text)).toEqual(["One", "Two", "Three"]);
    } finally {
      await h.close();
    }
  });

  test("leaves every foreign key intact across the operations", async () => {
    const h = await sqliteHarness();
    try {
      const f = h.fixture;
      const admin = await run(h.member(f.admin));
      const ordinary = await run(h.member(f.ordinary));
      const [a] = (await run(h.ops.add(admin, f.issue, { items: [{ text: "A" }, { text: "B" }] })))
        .items;
      const todos = (await run(h.stored(f.issue))).map((row) => row.id);
      await run(h.ops.edit(ordinary, f.issue, a!.id, { version: 1, done: true }));
      const reordered = await run(h.ops.reorder(admin, f.issue, [todos[1]!, todos[0]!]));
      await run(
        h.ops.edit(admin, f.issue, todos[1]!, { version: reordered.items[0]!.version }, true),
      );
      expect(await h.foreignKeyViolations()).toBe(0);
    } finally {
      await h.close();
    }
  });
});

describe.skipIf(!testDatabase)("todos on a fresh PostgreSQL database", () => {
  let root: PostgresRoot;
  beforeAll(async () => {
    root = await isolatedDatabase("todos_store");
  });
  afterAll(async () => {
    await root.drop();
  });

  todoScenarios(() => postgresHarness(root));
});
