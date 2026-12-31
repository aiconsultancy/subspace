import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, isNull } from "drizzle-orm";
import { Effect, type Scope } from "effect";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import { openSqlite, sqliteReadSnapshot, type SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { getIssue, listIssues, listRelations } from "../src/issues";
import { isProblem } from "../src/problems";
import * as postgres from "../src/schema";
import { listRelationsSqlite } from "../src/stores/issue-detail/sqlite";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { issueCursorScope } from "../src/stores/issue-page/cursor";
import { issuePageSqlite } from "../src/stores/issue-page/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase, withSqlite } from "./local-sqlite";

type PgDatabase = (typeof Database)["Service"];
type Insert<T extends { readonly $inferInsert: unknown }> = T["$inferInsert"];
type IssueInsert = Insert<typeof postgres.issues>;
type Viewer = { readonly id: string; readonly organisationId: string };
type Outcome<A> = { readonly value: A } | { readonly error: unknown };
type Detail = Effect.Success<ReturnType<typeof getIssue>>;
type Relations = Effect.Success<ReturnType<typeof listRelationsSqlite>>;
type Children = { readonly identifiers: readonly string[]; readonly nextCursor: string | null };
type RelationQuery = Parameters<typeof listRelationsSqlite>[3];

type Backend = {
  readonly detail: (viewer: Viewer, id: string) => Promise<Outcome<Detail>>;
  readonly relations: (
    viewer: Viewer,
    reference: string,
    query?: RelationQuery,
  ) => Promise<Outcome<Relations>>;
  readonly children: (
    viewer: Viewer,
    parent: string,
    cursor?: string,
  ) => Promise<Outcome<Children>>;
  readonly close: () => Promise<void>;
};

const uuid = (value: number) => `00000000-0000-4000-8000-${value.toString(16).padStart(12, "0")}`;

const ORG = uuid(0xa);
const FOREIGN_ORG = uuid(0x2);
const ADA = uuid(0x10);
const BO = uuid(0x11);
const DAN = uuid(0x12);
const IVY = uuid(0x13);
const FRAN = uuid(0x14);
const PROJECT = uuid(0x20);
const FOREIGN_PROJECT = uuid(0x21);
const TODO = uuid(0x30);
const STARTED = uuid(0x31);
const DUPLICATE = uuid(0x32);
const FOREIGN_TODO = uuid(0x33);
const PARENT = uuid(0x40);
const DETAIL = uuid(0x4a);
const DUPLICATE_TARGET = uuid(0x42);
const BLOCKER = uuid(0x43);
const BLOCKS_EARLY = uuid(0x44);
const BLOCKS_LATE = uuid(0x45);
const DUPLICATED_BY = uuid(0x46);
const RELATED = uuid(0x47);
const ARCHIVED_CHILD = uuid(0x48);
const FOREIGN_ISSUE = uuid(0x49);
const TODO_ONE = uuid(0x50);
const TODO_TWO = uuid(0x51);
const PAGED_RELATIONS = uuid(0x52);
const CHILDREN = Array.from({ length: 51 }, (_, index) => uuid(0x100 + index));
const CHILD_IDENTIFIERS = CHILDREN.map((_, index) => `DET-${100 + index}`);

const ARCHIVED_AT = new Date("2026-11-03T11:00:00.000Z");
const DONE_AT = new Date("2026-11-04T09:00:00.000Z");

const local: Viewer = { id: ADA, organisationId: ORG };

const sqliteMemberOf = (db: Pick<SqliteDatabase, "select">, viewer: Viewer) =>
  db
    .select()
    .from(sqlite.users)
    .where(
      and(eq(sqlite.users.organisationId, viewer.organisationId), eq(sqlite.users.id, viewer.id)),
    )
    .pipe(Effect.map(([row]) => row!));
const foreign: Viewer = { id: FRAN, organisationId: FOREIGN_ORG };

const description = `Check with @[Dan](member:${DAN}), @[Ivy](member:${IVY}) and @[Fran](member:${FRAN}).`;

const issue = (id: string, number: number, fields: Partial<IssueInsert> = {}): IssueInsert => ({
  id,
  organisationId: ORG,
  projectId: PROJECT,
  number,
  projectRank: number,
  subIssueRank: fields.parentId ? number : null,
  identifier: `DET-${number}`,
  title: `Detail ${number}`,
  summary: "Detail fixture",
  stateId: TODO,
  createdById: ADA,
  ...fields,
});

type Fixture = {
  readonly organisations: Insert<typeof postgres.organisations>[];
  readonly users: Insert<typeof postgres.users>[];
  readonly projects: Insert<typeof postgres.projects>[];
  readonly states: Insert<typeof postgres.states>[];
  readonly issues: IssueInsert[];
  readonly parents: (readonly [child: string, parent: string])[];
  readonly aliases: Insert<typeof postgres.issueAliases>[];
  readonly relations: Insert<typeof postgres.issueRelations>[];
  readonly todos: Insert<typeof postgres.todos>[];
  readonly subscriptions: Insert<typeof postgres.issueSubscriptions>[];
};

function fixture(): Fixture {
  return {
    organisations: [
      { id: ORG, provider: "dev", externalId: `detail-${ORG}` },
      { id: FOREIGN_ORG, provider: "dev", externalId: `detail-${FOREIGN_ORG}` },
    ],
    users: [
      {
        id: ADA,
        organisationId: ORG,
        subject: `ada-${ADA}@example.com`,
        displayName: "Ada",
        role: "admin",
        active: true,
      },
      {
        id: BO,
        organisationId: ORG,
        subject: `bo-${BO}@example.com`,
        displayName: "Bo",
        role: "member",
        active: true,
      },
      {
        id: DAN,
        organisationId: ORG,
        subject: `dan-${DAN}@example.com`,
        displayName: "Dan",
        role: "member",
        active: true,
      },
      {
        id: IVY,
        organisationId: ORG,
        subject: `ivy-${IVY}@example.com`,
        displayName: "Ivy",
        role: "member",
        active: false,
      },
      {
        id: FRAN,
        organisationId: FOREIGN_ORG,
        subject: `fran-${FRAN}@example.com`,
        displayName: "Fran",
        role: "admin",
        active: true,
      },
    ],
    projects: [
      {
        id: PROJECT,
        organisationId: ORG,
        key: "DET",
        name: "Detail",
        leadId: ADA,
        createdByUserId: ADA,
        defaultStateId: TODO,
      },
      {
        id: FOREIGN_PROJECT,
        organisationId: FOREIGN_ORG,
        key: "FOR",
        name: "Foreign",
        leadId: FRAN,
        createdByUserId: FRAN,
        defaultStateId: FOREIGN_TODO,
      },
    ],
    states: [
      {
        id: TODO,
        organisationId: ORG,
        projectId: PROJECT,
        name: "Todo",
        type: "unstarted",
        position: 1,
        isDefault: true,
      },
      {
        id: STARTED,
        organisationId: ORG,
        projectId: PROJECT,
        name: "Started",
        type: "started",
        position: 2,
        isDefault: false,
      },
      {
        id: DUPLICATE,
        organisationId: ORG,
        projectId: PROJECT,
        name: "Duplicate",
        type: "duplicate",
        position: 3,
        isDefault: false,
      },
      {
        id: FOREIGN_TODO,
        organisationId: FOREIGN_ORG,
        projectId: FOREIGN_PROJECT,
        name: "Todo",
        type: "unstarted",
        position: 1,
        isDefault: true,
      },
    ],
    issues: [
      issue(PARENT, 1, { type: "tracker", stateId: STARTED, archivedAt: ARCHIVED_AT }),
      issue(DETAIL, 2, { type: "tracker", stateId: STARTED, assigneeId: BO, description }),
      issue(DUPLICATE_TARGET, 3, { stateId: STARTED, archivedAt: ARCHIVED_AT }),
      issue(BLOCKS_EARLY, 4),
      issue(BLOCKER, 5),
      issue(BLOCKS_LATE, 41),
      issue(RELATED, 30),
      issue(DUPLICATED_BY, 20, { stateId: DUPLICATE }),
      issue(ARCHIVED_CHILD, 99, { archivedAt: ARCHIVED_AT, archivedById: ADA }),
      ...CHILDREN.map((id, index) => issue(id, 100 + index)),
      issue(PAGED_RELATIONS, 98),
      {
        id: FOREIGN_ISSUE,
        organisationId: FOREIGN_ORG,
        projectId: FOREIGN_PROJECT,
        number: 1,
        identifier: "FOR-1",
        title: "Foreign",
        summary: "Foreign fixture",
        stateId: FOREIGN_TODO,
        createdById: FRAN,
      },
    ],
    parents: [
      [DETAIL, PARENT],
      [ARCHIVED_CHILD, DETAIL],
      ...CHILDREN.map((child): [string, string] => [child, DETAIL]),
    ],
    aliases: [
      { organisationId: ORG, identifier: "OLD-2", issueId: DETAIL },
      { organisationId: FOREIGN_ORG, identifier: "OLD-2", issueId: FOREIGN_ISSUE },
    ],
    relations: [
      { organisationId: ORG, sourceId: DETAIL, targetId: DUPLICATE_TARGET, kind: "duplicateOf" },
      { organisationId: ORG, sourceId: DUPLICATED_BY, targetId: DETAIL, kind: "duplicateOf" },
      { organisationId: ORG, sourceId: DETAIL, targetId: BLOCKS_LATE, kind: "blocks" },
      { organisationId: ORG, sourceId: DETAIL, targetId: BLOCKS_EARLY, kind: "blocks" },
      { organisationId: ORG, sourceId: BLOCKER, targetId: DETAIL, kind: "blocks" },
      { organisationId: ORG, sourceId: DETAIL, targetId: RELATED, kind: "relatedTo" },
      ...CHILDREN.slice(0, 21).map((targetId) => ({
        organisationId: ORG,
        sourceId: PAGED_RELATIONS,
        targetId,
        kind: "blocks" as const,
      })),
    ],
    subscriptions: [
      {
        organisationId: ORG,
        issueId: PAGED_RELATIONS,
        userId: ADA,
        subscribed: true,
        explicitChoice: false,
      },
      {
        organisationId: ORG,
        issueId: PAGED_RELATIONS,
        userId: BO,
        subscribed: false,
        explicitChoice: true,
      },
    ],
    todos: [
      {
        id: TODO_ONE,
        organisationId: ORG,
        issueId: DETAIL,
        text: "Ship the detail port",
        position: 1,
        doneAt: DONE_AT,
        doneById: ADA,
        createdById: ADA,
      },
      {
        id: TODO_TWO,
        organisationId: ORG,
        issueId: DETAIL,
        text: "Write the notes",
        position: 2,
        createdById: ADA,
        updatedById: BO,
      },
    ],
  };
}

function seedPostgres(db: PgDatabase, f: Fixture) {
  return Effect.gen(function* () {
    yield* db.insert(postgres.organisations).values(f.organisations);
    yield* db.insert(postgres.users).values(f.users);
    yield* db.insert(postgres.projects).values(f.projects);
    yield* db.insert(postgres.states).values(f.states);
    yield* db.insert(postgres.issues).values(f.issues);
    yield* Effect.forEach(f.parents, ([child, parent]) =>
      db
        .update(postgres.issues)
        .set({ parentId: parent, subIssueRank: postgres.issues.number })
        .where(eq(postgres.issues.id, child)),
    );
    yield* db.insert(postgres.issueAliases).values(f.aliases);
    yield* db.insert(postgres.issueRelations).values(f.relations);
    yield* db.insert(postgres.issueSubscriptions).values(f.subscriptions);
    yield* db.insert(postgres.todos).values(f.todos);
  });
}

function seedSqlite(db: SqliteDatabase, f: Fixture) {
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values(f.organisations);
    yield* db.insert(sqlite.users).values(f.users);
    yield* db.insert(sqlite.projects).values(f.projects);
    yield* db
      .insert(sqlite.states)
      .values(f.states.map((state) => ({ ...state, ...workflowStateNameValues(state) })));
    yield* db
      .insert(sqlite.issues)
      .values(f.issues.map((row) => ({ ...row, ...issueTextValues(row) })));
    yield* Effect.forEach(f.parents, ([child, parent]) =>
      db
        .update(sqlite.issues)
        .set({ parentId: parent, subIssueRank: sqlite.issues.number })
        .where(eq(sqlite.issues.id, child)),
    );
    yield* db.insert(sqlite.issueAliases).values(f.aliases);
    yield* db.insert(sqlite.issueRelations).values(f.relations);
    yield* db.insert(sqlite.issueSubscriptions).values(f.subscriptions);
    yield* db.insert(sqlite.todos).values(f.todos);
  });
}

const outcome = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.map((value): Outcome<A> => ({ value })),
    Effect.catch((error) => Effect.succeed<Outcome<A>>({ error })),
  );

const value = <A>(result: Outcome<A>): A => {
  if ("error" in result) throw result.error;
  return result.value;
};

const statusOf = (result: Outcome<unknown>) =>
  "error" in result && isProblem(result.error) ? result.error.status : undefined;

const linkView = ({ id, identifier, kind }: { id: string; identifier: string; kind: string }) => ({
  id,
  identifier,
  kind,
});

const linkedKinds = [
  { id: BLOCKER, identifier: "DET-5", kind: "blockedBy" },
  { id: BLOCKS_LATE, identifier: "DET-41", kind: "blocks" },
  { id: BLOCKS_EARLY, identifier: "DET-4", kind: "blocks" },
  { id: DUPLICATE_TARGET, identifier: "DET-3", kind: "duplicateOf" },
  { id: DUPLICATED_BY, identifier: "DET-20", kind: "duplicatedBy" },
  { id: RELATED, identifier: "DET-30", kind: "relatedTo" },
];

function defineScenarios(getBackend: () => Backend) {
  test("parent and duplicate references keep their directions and include archived targets", async () => {
    const { detail } = getBackend();
    const child = value(await detail(local, DETAIL));
    expect(child.parent).toEqual({
      id: PARENT,
      identifier: "DET-1",
      title: "Detail 1",
      summary: "Detail fixture",
      type: "tracker",
      state: { id: STARTED, name: "Started", type: "started" },
      archived: true,
    });
    expect(child.duplicateOf).toMatchObject({
      id: DUPLICATE_TARGET,
      identifier: "DET-3",
      archived: true,
    });
    expect(value(await detail(local, PARENT)).parent).toBeNull();
    expect(value(await detail(local, DUPLICATED_BY)).duplicateOf).toMatchObject({
      id: DETAIL,
      identifier: "DET-2",
    });
    expect(value(await detail(local, DUPLICATE_TARGET)).duplicateOf).toBeNull();
    expect(value(await detail(local, PARENT)).archivedAt).toBe(ARCHIVED_AT.toISOString());
  }, 20000);

  test("upper-case UUID detail keeps the canonical child cursor scope", async () => {
    const { detail, children } = getBackend();
    const lower = value(await detail(local, DETAIL));
    const upper = value(await detail(local, DETAIL.toUpperCase()));
    const upperOrganisation = value(
      await detail({ ...local, organisationId: ORG.toUpperCase() }, DETAIL.toUpperCase()),
    );
    expect(upperOrganisation.duplicateOf).toMatchObject({ id: DUPLICATE_TARGET });
    expect(upperOrganisation.parent).toEqual(lower.parent);
    expect(upper.id).toBe(DETAIL);
    expect(upper.parent).toEqual(lower.parent);
    expect(upper.duplicateOf).toEqual(lower.duplicateOf);
    expect(upper.children.items).toEqual(lower.children.items);
    expect(upper.children.nextCursor).toEqual(expect.any(String));
    expect(upper.children.nextCursor).toBe(lower.children.nextCursor);
    expect(value(await children(local, DETAIL, upper.children.nextCursor ?? undefined))).toEqual({
      identifiers: ["DET-150"],
      nextCursor: null,
    });
  }, 20000);

  test("active children page in sibling order, leave archived children out and continue", async () => {
    const { detail, children } = getBackend();
    const parent = value(await detail(local, DETAIL));
    expect(parent.children.items.map(({ identifier }) => identifier)).toEqual(
      CHILD_IDENTIFIERS.slice(0, 50),
    );
    expect(parent.children.nextCursor).toEqual(expect.any(String));
    expect(parent.progress).toMatchObject({ total: 51, done: 0, hasMore: true });
    expect(value(await children(local, DETAIL, parent.children.nextCursor ?? undefined))).toEqual({
      identifiers: ["DET-150"],
      nextCursor: null,
    });
    expect(value(await detail(local, PARENT)).children).toMatchObject({
      items: [{ id: DETAIL }],
      nextCursor: null,
    });
  }, 20000);

  test("mentions and todos come from the detail's own records", async () => {
    const { detail } = getBackend();
    const found = value(await detail(local, DETAIL));
    expect(found.mentions).toEqual([
      { userId: DAN, status: "canRead", displayName: "Dan", role: "human", reason: null },
      { userId: IVY, status: "notMember", displayName: null, role: null, reason: null },
      { userId: FRAN, status: "notMember", displayName: null, role: null, reason: null },
    ]);
    expect(found.todos.map(({ text, done, position }) => ({ text, done, position }))).toEqual([
      { text: "Ship the detail port", done: true, position: 1 },
      { text: "Write the notes", done: false, position: 2 },
    ]);
    expect(found.todos[0]).toMatchObject({
      createdBy: { displayName: "Ada" },
      doneBy: { displayName: "Ada" },
      updatedBy: null,
    });
    expect(found.todos[1]).toMatchObject({
      createdBy: { displayName: "Ada" },
      updatedBy: { displayName: "Bo" },
      doneBy: null,
    });
    expect(found.todoCounts).toEqual({ total: 2, done: 1 });
    expect(found.assignee).toMatchObject({ displayName: "Bo" });
    expect(found.createdBy).toMatchObject({ displayName: "Ada" });
  }, 20000);

  test("foreign records and aliases resolve only inside their organisation", async () => {
    const { detail, relations } = getBackend();
    expect(statusOf(await detail(foreign, DETAIL))).toBe(404);
    expect(statusOf(await detail(local, FOREIGN_ISSUE))).toBe(404);
    expect(statusOf(await relations(foreign, "DET-2"))).toBe(404);
    expect(statusOf(await relations(local, "FOR-1"))).toBe(404);
    expect(value(await relations(local, "OLD-2"))).toEqual(value(await relations(local, DETAIL)));
    expect(value(await relations(foreign, "old-2"))).toEqual({ items: [], nextCursor: null });
  }, 20000);

  test("embedded relation pages continue on the relations route", async () => {
    const { detail, relations } = getBackend();
    const mixed = value(await detail(local, DETAIL));
    expect(mixed.relations).toEqual(value(await relations(local, DETAIL, { limit: 20 })));
    const first = value(await detail(local, PAGED_RELATIONS)).relations;
    expect(first.items.map(({ identifier }) => identifier)).toEqual(CHILD_IDENTIFIERS.slice(0, 20));
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(first).toEqual(value(await relations(local, PAGED_RELATIONS, { limit: 20 })));
    expect(
      value(await relations(local, PAGED_RELATIONS, { cursor: first.nextCursor! })),
    ).toMatchObject({
      items: [{ identifier: CHILD_IDENTIFIERS[20], kind: "blocks" }],
      nextCursor: null,
    });
    expect(value(await detail(local, PARENT)).relations).toEqual({ items: [], nextCursor: null });
  }, 20000);

  test("detail returns the viewer's own implicit, explicit or absent subscription", async () => {
    const { detail } = getBackend();
    expect(value(await detail(local, PAGED_RELATIONS)).subscription).toEqual({
      subscribed: true,
      explicitChoice: false,
    });
    expect(value(await detail({ ...local, id: BO }, PAGED_RELATIONS)).subscription).toEqual({
      subscribed: false,
      explicitChoice: true,
    });
    expect(value(await detail({ ...local, id: DAN }, PAGED_RELATIONS)).subscription).toEqual({
      subscribed: false,
      explicitChoice: false,
    });
  }, 20000);

  test("relation direction is relative to the requested issue and archives are opt-out", async () => {
    const { relations } = getBackend();
    for (const kind of [
      "blocks",
      "blockedBy",
      "duplicateOf",
      "duplicatedBy",
      "relatedTo",
    ] as const) {
      const expected = linkedKinds.filter((item) => item.kind === kind);
      expect(value(await relations(local, DETAIL, { kind })).items.map(linkView)).toEqual(expected);
    }
    const active = value(await relations(local, DETAIL, { includeArchived: false }));
    expect(active.items.map(linkView)).toEqual(
      linkedKinds.filter(({ id }) => id !== DUPLICATE_TARGET),
    );
    const first = value(await relations(local, DETAIL, { kind: "blocks", limit: 1 }));
    const cursor = first.nextCursor!;
    expect(cursor).toBeString();
    const next = value(
      await relations(local, "OLD-2", { cursor, kind: "blocks", includeArchived: true }),
    );
    expect(next.items.map(linkView)).toEqual(linkedKinds.slice(2, 3));
    expect(next.nextCursor).toBeNull();
    expect(statusOf(await relations(local, DETAIL, { cursor, kind: "blockedBy" }))).toBe(400);
    expect(
      statusOf(await relations(local, DETAIL, { cursor, kind: "blocks", includeArchived: false })),
    ).toBe(400);
  });

  test("relation pages keep directed kinds, key order and cursors", async () => {
    const { relations } = getBackend();
    const first = value(await relations(local, DETAIL, { limit: 2 }));
    expect(first.items.map(linkView)).toEqual(linkedKinds.slice(0, 2));
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = value(
      await relations(local, DETAIL, { limit: 2, cursor: first.nextCursor ?? undefined }),
    );
    expect(second.items.map(linkView)).toEqual(linkedKinds.slice(2, 4));
    const last = value(
      await relations(local, DETAIL, { limit: 2, cursor: second.nextCursor ?? undefined }),
    );
    expect(last.items.map(linkView)).toEqual(linkedKinds.slice(4));
    expect(last.nextCursor).toBeNull();
    expect(value(await relations(local, DETAIL)).items.map(linkView)).toEqual(linkedKinds);
    expect(value(await relations(local, PARENT))).toEqual({ items: [], nextCursor: null });
    expect(
      statusOf(await relations(local, DUPLICATE_TARGET, { cursor: first.nextCursor ?? undefined })),
    ).toBe(400);
  }, 20000);
}

function sqliteBackend(): Promise<Backend> {
  return isolatedSqliteDatabase().then(async ({ path, drop }) => {
    const run = <A>(use: (db: SqliteDatabase) => Effect.Effect<A, unknown, Scope.Scope>) =>
      Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(path), use)));
    await run((db) => seedSqlite(db, fixture()));
    return {
      detail: (viewer, id) =>
        run((db) =>
          outcome(
            Effect.flatMap(sqliteMemberOf(db, viewer), (member) =>
              getIssue({ ...member, organisationId: viewer.organisationId }, id),
            ).pipe(
              Effect.provideService(SelectedDatabase, {
                backend: "sqlite",
                ...sqliteIssueActivity(db, () => Effect.void),
              }),
            ),
          ),
        ),
      relations: (viewer, reference, query = {}) =>
        run((db) =>
          outcome(
            Effect.flatMap(sqliteMemberOf(db, viewer), (member) =>
              listRelationsSqlite(db, member, reference, query),
            ),
          ),
        ),
      children: (viewer, parent, cursor) =>
        run((db) =>
          outcome(
            sqliteReadSnapshot(
              db.transaction((tx) =>
                Effect.map(
                  issuePageSqlite(
                    tx,
                    viewer.organisationId,
                    and(eq(sqlite.issues.parentId, parent), isNull(sqlite.issues.archivedAt)),
                    issueCursorScope(viewer, { parent, order: "manual" }),
                    50,
                    cursor,
                  ),
                  ({ items, nextCursor }) => ({
                    identifiers: items.map(({ issue: row }) => row.identifier),
                    nextCursor,
                  }),
                ),
              ),
            ),
          ),
        ),
      close: drop,
    };
  });
}

function postgresBackend(): Promise<Backend> {
  return isolatedDatabase("issue_detail").then(async (database) => {
    const layer = databaseLayer(database.url, 2);
    const run = <A>(
      use: (db: PgDatabase) => Effect.Effect<A, unknown, Database | SelectedDatabase>,
    ) => Effect.runPromise(Effect.flatMap(Database, use).pipe(Effect.provide(layer)));
    await run((db) => seedPostgres(db, fixture()));
    const memberRow = (db: PgDatabase, viewer: Viewer) =>
      Effect.map(
        db.select().from(postgres.users).where(eq(postgres.users.id, viewer.id)),
        ([row]) => row!,
      );
    return {
      detail: (viewer, id) =>
        run((db) =>
          outcome(
            Effect.flatMap(memberRow(db, viewer), (member) =>
              getIssue({ ...member, organisationId: viewer.organisationId }, id),
            ),
          ),
        ),
      relations: (viewer, reference, query = {}) =>
        run((db) =>
          outcome(
            Effect.flatMap(memberRow(db, viewer), (member) =>
              listRelations(member, reference, query),
            ),
          ),
        ),
      children: (viewer, parent, cursor) =>
        run((db) =>
          outcome(
            Effect.flatMap(memberRow(db, viewer), (member) =>
              Effect.map(
                listIssues(member, { parent, order: "manual", cursor, limit: 50 }),
                ({ items, nextCursor }) => ({
                  identifiers: items.map(({ identifier }) => identifier),
                  nextCursor,
                }),
              ),
            ),
          ),
        ),
      close: () => database.drop(),
    };
  });
}

describe("SQLite issue detail", () => {
  let backend: Backend;

  beforeAll(async () => {
    backend = await sqliteBackend();
  }, 30000);

  afterAll(async () => {
    await backend.close();
  });

  defineScenarios(() => backend);

  test(
    "the detail reads the caller's transaction, including its uncommitted writes",
    () =>
      withSqlite((db) =>
        Effect.gen(function* () {
          yield* seedSqlite(db, fixture());
          const row = issue(uuid(0x300), 300, { parentId: DETAIL });
          const counted = yield* db.transaction((tx) =>
            Effect.gen(function* () {
              yield* tx.insert(sqlite.issues).values({ ...row, ...issueTextValues(row) });
              const member = yield* sqliteMemberOf(tx, local);
              return yield* getIssue(member, DETAIL).pipe(
                Effect.provideService(SelectedDatabase, {
                  backend: "sqlite",
                  ...sqliteIssueActivity(db, () => Effect.void),
                }),
              );
            }),
          );
          expect(counted.progress).toMatchObject({ total: 52 });
          expect(counted.children.items.map(({ identifier }) => identifier)).toEqual(
            CHILD_IDENTIFIERS.slice(0, 50),
          );
        }),
      ),
    20000,
  );
});

describe.skipIf(!testDatabase)("PostgreSQL issue detail", () => {
  let backend: Backend;

  beforeAll(async () => {
    backend = await postgresBackend();
  }, 30000);

  afterAll(async () => {
    await backend.close();
  });

  defineScenarios(() => backend);
});
