import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import * as postgres from "../src/schema";
import { planMoveSqlite, previewMoveSqlite } from "../src/stores/move-planning/sqlite";
import { type MovePlan, type MoveQuery, planMoveWith } from "../src/stores/move-planning/policy";
import { movePlanningPostgres } from "../src/stores/move-planning/postgres";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

// One move-planning fixture, seeded into a migrated SQLite file and a migrated PostgreSQL database
// with the same identifiers, so the plans and tokens can be compared across engines.

type Outcome = { readonly value: MovePlan } | { readonly error: unknown };
type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

type Backend = {
  readonly preview: (reference: string, input: MoveQuery) => Promise<Outcome>;
  readonly write: (reference: string, input: MoveQuery) => Promise<Outcome>;
  readonly close: () => Promise<void>;
};

const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const ids = {
  org: id(1),
  foreignOrg: id(2),
  member: id(3),
  foreignMember: id(4),
  src: id(10),
  dst: id(11),
  archived: id(12),
  other: id(13),
  bare: id(14),
  foreign: id(15),
  backlog: id(20),
  started: id(21),
  done: id(22),
  dStartedLate: id(40),
  dStartedEarly: id(41),
  dBacklog: id(42),
  dDone: id(43),
  bareBacklog: id(50),
  otherState: id(60),
  foreignState: id(70),
  parent: id(99),
  root: id(100),
  late: id(101),
  early: id(102),
  grand: id(103),
  standalone: id(104),
  crossRoot: id(110),
  crossChild: id(111),
};
const toDst: MoveQuery = { destinationProjectId: ids.dst, version: 3 };

type ProjectFields = {
  id: string;
  key: string;
  name: string;
  organisationId?: string;
  leadId?: string;
  createdByUserId?: string;
  estimateScale?: "notUsed" | "fibonacci";
  version?: number;
  nextIssueNumber?: number;
  requiredHumanApprovalTypes?: string[];
  archivedAt?: Date;
  archivedByUserId?: string;
};

type IssueFields = {
  id: string;
  projectId: string;
  stateId: string;
  identifier: string;
  number: number;
  parentId?: string;
  estimate?: number;
  version?: number;
  archivedAt?: Date;
  archivedById?: string;
};

function fixtureRows() {
  const organisations = [
    { id: ids.org, provider: "dev" as const, externalId: ids.org },
    { id: ids.foreignOrg, provider: "dev" as const, externalId: ids.foreignOrg },
  ];
  const users = [
    { id: ids.member, organisationId: ids.org, subject: "jack@example.com", displayName: "Jack" },
    {
      id: ids.foreignMember,
      organisationId: ids.foreignOrg,
      subject: "other@example.com",
      displayName: "Other",
    },
  ];
  const project = (fields: ProjectFields) => ({
    organisationId: ids.org,
    leadId: ids.member,
    createdByUserId: ids.member,
    defaultStateId: id(999),
    ...fields,
  });
  const projects = [
    project({ id: ids.src, key: "SRC", name: "Source", version: 4, nextIssueNumber: 11 }),
    project({
      id: ids.dst,
      key: "DST",
      name: "Destination",
      version: 2,
      nextIssueNumber: 5,
      estimateScale: "fibonacci",
      requiredHumanApprovalTypes: ["spec"],
    }),
    project({
      id: ids.archived,
      key: "ARC",
      name: "Archived",
      nextIssueNumber: 1,
      archivedAt: new Date("2026-01-01T00:00:00Z"),
      archivedByUserId: ids.member,
    }),
    project({ id: ids.other, key: "OTH", name: "Other", nextIssueNumber: 2 }),
    project({ id: ids.bare, key: "BARE", name: "Bare", nextIssueNumber: 1 }),
    project({
      id: ids.foreign,
      organisationId: ids.foreignOrg,
      leadId: ids.foreignMember,
      createdByUserId: ids.foreignMember,
      key: "FOR",
      name: "Foreign",
    }),
  ];
  const state = (
    id: string,
    projectId: string,
    name: string,
    type: "backlog" | "started" | "completed",
    position: number,
  ) => ({ id, organisationId: ids.org, projectId, name, type, position });
  const states = [
    state(ids.backlog, ids.src, "Backlog", "backlog", 0),
    state(ids.started, ids.src, "Doing", "started", 1),
    state(ids.done, ids.src, "Done", "completed", 2),
    state(ids.dBacklog, ids.dst, "Queued", "backlog", 0),
    state(ids.dStartedEarly, ids.dst, "Doing early", "started", 1),
    state(ids.dStartedLate, ids.dst, "Doing late", "started", 3),
    state(ids.dDone, ids.dst, "Shipped", "completed", 4),
    state(ids.bareBacklog, ids.bare, "Backlog", "backlog", 0),
    state(ids.otherState, ids.other, "Other backlog", "backlog", 0),
  ];
  const issue = (fields: IssueFields) => ({
    organisationId: ids.org,
    createdById: ids.member,
    title: fields.identifier,
    summary: "Move planning fixture.",
    description: "Issue discussion that must not affect the move plan. ".repeat(40),
    estimate: null,
    parentId: null,
    version: 1,
    ...fields,
  });
  const issues = [
    issue({
      id: ids.parent,
      projectId: ids.src,
      stateId: ids.backlog,
      identifier: "SRC-9",
      number: 9,
    }),
    issue({
      id: ids.root,
      projectId: ids.src,
      stateId: ids.started,
      identifier: "SRC-1",
      number: 1,
      parentId: ids.parent,
      estimate: 13,
      version: 3,
    }),
    issue({
      id: ids.late,
      projectId: ids.src,
      stateId: ids.backlog,
      identifier: "SRC-2",
      number: 2,
      parentId: ids.root,
      estimate: 5,
    }),
    issue({
      id: ids.early,
      projectId: ids.src,
      stateId: ids.done,
      identifier: "SRC-10",
      number: 10,
      parentId: ids.root,
    }),
    issue({
      id: ids.grand,
      projectId: ids.src,
      stateId: ids.started,
      identifier: "SRC-3",
      number: 3,
      parentId: ids.late,
      estimate: 8,
      archivedAt: new Date("2026-01-02T00:00:00Z"),
      archivedById: ids.member,
    }),
    issue({
      id: ids.standalone,
      projectId: ids.src,
      stateId: ids.started,
      identifier: "SRC-4",
      number: 4,
    }),
    issue({
      id: ids.crossRoot,
      projectId: ids.src,
      stateId: ids.backlog,
      identifier: "SRC-6",
      number: 6,
    }),
    issue({
      id: ids.crossChild,
      projectId: ids.other,
      stateId: ids.otherState,
      identifier: "OTH-1",
      number: 1,
      parentId: ids.crossRoot,
    }),
  ];
  return { organisations, users, projects, states, issues };
}

function seedSqlite(tx: SqliteTransaction) {
  const rows = fixtureRows();
  return Effect.gen(function* () {
    yield* tx.insert(sqlite.organisations).values(rows.organisations);
    yield* tx.insert(sqlite.users).values(rows.users);
    yield* tx.insert(sqlite.projects).values(rows.projects);
    yield* tx
      .insert(sqlite.states)
      .values(rows.states.map((state) => ({ ...state, ...workflowStateNameValues(state) })));
    yield* tx
      .insert(sqlite.issues)
      .values(rows.issues.map((issue) => ({ ...issue, ...issueTextValues(issue) })));
  });
}

function seedPostgres(db: EffectPgDatabase) {
  const rows = fixtureRows();
  return Effect.gen(function* () {
    yield* db.insert(postgres.organisations).values(rows.organisations);
    yield* db.insert(postgres.users).values(rows.users);
    yield* db.insert(postgres.projects).values(rows.projects);
    yield* db.insert(postgres.states).values(rows.states);
    yield* db.insert(postgres.issues).values(rows.issues);
  });
}

const outcome = (effect: Effect.Effect<MovePlan, unknown>) =>
  Effect.match(effect, {
    onFailure: (error): Outcome => ({ error }),
    onSuccess: (value): Outcome => ({ value }),
  });

async function openSqliteBackend(): Promise<Backend> {
  const { path, drop } = await isolatedSqliteDatabase();
  const run = <A, E>(use: (db: SqliteDatabase) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(path), use)));
  const member = await run((db) =>
    db.transaction((tx) =>
      Effect.gen(function* () {
        yield* seedSqlite(tx);
        const [row] = yield* tx.select().from(sqlite.users).where(eq(sqlite.users.id, ids.member));
        if (!row) return yield* Effect.die("Expected the seeded member.");
        return row;
      }),
    ),
  );
  return {
    preview: (reference, input) =>
      run((db) => outcome(previewMoveSqlite(db, member, reference, input))),
    write: (reference, input) =>
      run((db) => db.transaction((tx) => outcome(planMoveSqlite(tx, member, reference, input)))),
    close: drop,
  };
}

async function openPostgresBackend(): Promise<{ backend: Backend; drop: () => Promise<void> }> {
  const database = await isolatedDatabase("move_planning");
  const layer = databaseLayer(database.url, 2);
  const run = <A, E>(use: (db: EffectPgDatabase) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.flatMap(Database, use).pipe(Effect.provide(layer)));
  const member = await run((db) =>
    db.transaction((tx) =>
      Effect.gen(function* () {
        yield* seedPostgres(tx);
        const [row] = yield* tx
          .select()
          .from(postgres.users)
          .where(eq(postgres.users.id, ids.member));
        if (!row) return yield* Effect.die("Expected the seeded member.");
        return row;
      }),
    ),
  );
  const previewOptions = { isolationLevel: "repeatable read", accessMode: "read only" } as const;
  return {
    drop: database.drop,
    backend: {
      preview: (reference, input) =>
        run((db) =>
          db.transaction(
            (tx) =>
              outcome(planMoveWith(movePlanningPostgres(tx), member, reference, input, false)),
            previewOptions,
          ),
        ),
      write: (reference, input) =>
        run((db) =>
          db.transaction((tx) =>
            outcome(planMoveWith(movePlanningPostgres(tx), member, reference, input, true)),
          ),
        ),
      close: database.drop,
    },
  };
}

async function expectPlan(pending: Promise<Outcome>) {
  const result = await pending;
  if ("error" in result) throw new Error(`Expected a plan, got ${JSON.stringify(result.error)}`);
  return result.value;
}

const expectedItems = [
  {
    id: ids.root,
    version: 3,
    oldIdentifier: "SRC-1",
    newIdentifier: "DST-5",
    stateId: ids.dStartedEarly,
    stateName: "Doing early",
    cycleCleared: false,
    milestoneCleared: false,
    estimateCleared: true,
    parentDetached: true,
    archived: false,
  },
  {
    id: ids.early,
    version: 1,
    oldIdentifier: "SRC-10",
    newIdentifier: "DST-6",
    stateId: ids.dDone,
    stateName: "Shipped",
    cycleCleared: false,
    milestoneCleared: false,
    estimateCleared: false,
    parentDetached: false,
    archived: false,
  },
  {
    id: ids.late,
    version: 1,
    oldIdentifier: "SRC-2",
    newIdentifier: "DST-7",
    stateId: ids.dBacklog,
    stateName: "Queued",
    cycleCleared: false,
    milestoneCleared: false,
    estimateCleared: false,
    parentDetached: false,
    archived: false,
  },
  {
    id: ids.grand,
    version: 1,
    oldIdentifier: "SRC-3",
    newIdentifier: "DST-8",
    stateId: ids.dStartedEarly,
    stateName: "Doing early",
    cycleCleared: false,
    milestoneCleared: false,
    estimateCleared: false,
    parentDetached: false,
    archived: true,
  },
];

const refusals: [string, string, MoveQuery, number, string][] = [
  ["an unknown issue", "SRC-404", toDst, 404, "Issue not found."],
  [
    "the source as its own destination",
    ids.root,
    { destinationProjectId: ids.src, version: 3 },
    409,
    "Select a different active destination project.",
  ],
  [
    "an archived destination",
    ids.root,
    { destinationProjectId: ids.archived, version: 3 },
    409,
    "Select a different active destination project.",
  ],
  [
    "a destination in another organisation",
    ids.root,
    { destinationProjectId: ids.foreign, version: 3 },
    404,
    "Project not found.",
  ],
  [
    "a missing destination",
    ids.root,
    { destinationProjectId: id(999), version: 3 },
    404,
    "Project not found.",
  ],
  [
    "a destination without an equivalent state",
    ids.root,
    { destinationProjectId: ids.bare, version: 3 },
    409,
    "The destination has no equivalent workflow state.",
  ],
  [
    "a descendant in another project",
    ids.crossRoot,
    { destinationProjectId: ids.dst, version: 1 },
    409,
    "Resolve cross-project descendants before moving this issue.",
  ],
];

function scenarios(backend: () => Backend) {
  test("orders the subtree bytewise and maps states, estimates and detachment", async () => {
    const plan = await expectPlan(backend().preview(ids.root.toUpperCase(), toDst));
    expect(plan.issues).toEqual(expectedItems);
    expect(plan.source).toEqual({ id: ids.src, key: "SRC", name: "Source" });
    expect(plan.destination).toEqual({ id: ids.dst, key: "DST", name: "Destination" });
    expect(plan.firstNumber).toBe(5);
    expect(plan.approvalPolicy).toEqual({
      requireFrontendDesignApproval: false,
      requiredHumanApprovalTypes: ["spec"],
    });
    expect(plan.approvalChecks).toEqual([
      { id: ids.root, projectId: ids.dst },
      { id: ids.grand, projectId: ids.dst },
    ]);
    expect(plan.token).toBe("4ceff3843b20cb3183a9d6d96ebfa2f89fe0ef769572aca190839dfc53260253");
  });

  test("an identifier in any case and a destination in any UUID case name the same plan", async () => {
    const b = backend();
    const base = await expectPlan(b.preview(ids.root, toDst));
    const byIdentifier = await expectPlan(
      b.preview("src-1", { destinationProjectId: ids.dst.toUpperCase(), version: 3 }),
    );
    expect(byIdentifier).toEqual(base);
  });

  test("a stale version is refused with the current version", async () => {
    const result = await backend().preview(ids.root, { ...toDst, version: 2 });
    expect(result).toEqual({
      error: expect.objectContaining({
        status: 409,
        detail: "The issue version is stale.",
        currentVersion: 3,
      }),
    });
  });

  test.each(refusals)("refuses %s", async (_label, reference, input, status, detail) => {
    const result = await backend().preview(reference, input);
    expect(result).toEqual({ error: expect.objectContaining({ status, detail }) });
  });

  test("the write plan is the preview's plan", async () => {
    const b = backend();
    expect(await b.write(ids.root, toDst)).toEqual(await b.preview(ids.root, toDst));
  });
}

let sqliteBackend: Backend;

beforeAll(async () => {
  sqliteBackend = await openSqliteBackend();
});

afterAll(async () => {
  await sqliteBackend?.close();
});

describe("the SQLite move plan", () => {
  scenarios(() => sqliteBackend);
});

describe.skipIf(!testDatabase)("the PostgreSQL move plan", () => {
  let pg: Awaited<ReturnType<typeof openPostgresBackend>>;

  beforeAll(async () => {
    pg = await openPostgresBackend();
  });

  afterAll(async () => {
    await pg?.drop();
  });

  scenarios(() => pg.backend);

  test("both engines produce the same plan and token, in preview and in the write transaction", async () => {
    const sqlitePreview = await expectPlan(sqliteBackend.preview(ids.root, toDst));
    const sqliteWrite = await expectPlan(sqliteBackend.write(ids.root, toDst));
    const pgPreview = await expectPlan(pg.backend.preview(ids.root, toDst));
    const pgWrite = await expectPlan(pg.backend.write(ids.root, toDst));
    expect(sqliteWrite).toEqual(sqlitePreview);
    expect(pgPreview).toEqual(sqlitePreview);
    expect(pgWrite).toEqual(pgPreview);
    expect(sqlitePreview.issues).toEqual(expectedItems);
  });
});
