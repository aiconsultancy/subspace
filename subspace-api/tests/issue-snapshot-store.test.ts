import { agentNameValues } from "../src/db/sqlite-agent-name";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, inArray, type SQL } from "drizzle-orm";
import { Effect, type Scope } from "effect";
import { Database, databaseLayer } from "../src/db";
import { openSqlite, sqliteReadSnapshot, type SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { shipNameValues } from "../src/db/sqlite-ship-name";
import { issueRowsById } from "../src/issues";
import type { Member } from "../src/identity";
import * as postgres from "../src/schema";
import type {
  IssueSnapshot,
  SnapshotRow,
  SnapshotStateType,
} from "../src/stores/issue-snapshot/contract";
import { issueSnapshotPostgres } from "../src/stores/issue-snapshot/postgres";
import { issueSnapshotSqlite } from "../src/stores/issue-snapshot/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

type PgDatabase = (typeof Database)["Service"];
type Insert<T extends { readonly $inferInsert: unknown }> = T["$inferInsert"];
type IssueInsert = Insert<typeof postgres.issues>;
type IssueDtos = Effect.Success<ReturnType<typeof issueRowsById>>;

const uuid = (value: number) => `00000000-0000-4000-8000-${value.toString(16).padStart(12, "0")}`;

const ORG = uuid(0x1);
const FOREIGN_ORG = uuid(0x2);
const ADA = uuid(0x10);
const BO = uuid(0x11);
const DAN = uuid(0x12);
const CASSIE = uuid(0x13);
const FRAN = uuid(0x14);
const FLEET = uuid(0x20);
const SHIP = uuid(0x21);
const PROJECT = uuid(0x30);
const FOREIGN_PROJECT = uuid(0x31);
const TODO = uuid(0x40);
const STARTED = uuid(0x41);
const DONE = uuid(0x42);
const CANCELED = uuid(0x43);
const DUPLICATE = uuid(0x44);
const FOREIGN_TODO = uuid(0x45);
const FOREIGN_DONE = uuid(0x46);
const ALPHA = uuid(0x50);
const BETA = uuid(0x51);
const GAMMA = uuid(0x52);
const FOREIGN_LABEL = uuid(0x53);

const ONE = uuid(0x100);
const TWO = uuid(0x101);
const THREE = uuid(0x102);
const FOUR = uuid(0x103);
const FIVE = uuid(0x104);
const TRACKER = uuid(0x110);
const CHILD_TODO = uuid(0x111);
const CHILD_STARTED = uuid(0x112);
const CHILD_DONE = uuid(0x113);
const CHILD_CANCELED = uuid(0x114);
const CHILD_DUPLICATE = uuid(0x115);
const NESTED_TRACKER = uuid(0x116);
const GRANDCHILD_DONE = uuid(0x117);
const ARCHIVED_CHILD = uuid(0x118);
const ARCHIVED_GRANDCHILD = uuid(0x119);
const ARCHIVED_NESTED = uuid(0x11a);
const ARCHIVED_NESTED_CHILD = uuid(0x11b);
const CYCLE_TRACKER = uuid(0x120);
const CYCLE_ISSUE = uuid(0x121);
const SHARED_OUTER = uuid(0x130);
const SHARED_TRACKER = uuid(0x131);
const SHARED_ISSUE = uuid(0x132);
const BULK_TRACKER = uuid(0x140);
const BULK = Array.from({ length: 45 }, (_, index) => uuid(0x141 + index));
const FOREIGN_TRACKER = uuid(0x180);
const FOREIGN_ISSUE = uuid(0x181);

const CM_ONE = uuid(0x200);
const CM_TWO = uuid(0x201);
const CM_DELETED = uuid(0x202);
const CM_FOREIGN = uuid(0x203);
const TD_ONE = uuid(0x210);
const TD_TWO = uuid(0x211);
const TD_THREE = uuid(0x212);
const TD_FOREIGN = uuid(0x213);
const E_TIE_A = uuid(0x300);
const E_TIE_B = uuid(0x301);
const E_TWO = uuid(0x302);
const E_FOREIGN = uuid(0x303);
const E_OLD = uuid(0x3ff);
const PR_OPEN = uuid(0x400);
const PR_MERGED = uuid(0x401);
const PR_CLOSED = uuid(0x402);
const PR_FOREIGN = uuid(0x410);

const T_OLD = new Date("2026-11-01T09:00:00.000Z");
const T_TIE = new Date("2026-11-02T10:00:00.000Z");
const ARCHIVED_AT = new Date("2026-11-03T11:00:00.000Z");
const SEEN_OPEN = new Date("2026-11-20T08:00:00.000Z");
const SEEN_MERGED = new Date("2026-11-21T08:00:00.000Z");
const SEEN_CLOSED = new Date("2026-11-22T08:00:00.000Z");

const HOME_ISSUES = [
  ONE,
  TWO,
  THREE,
  FOUR,
  FIVE,
  TRACKER,
  CHILD_TODO,
  CHILD_STARTED,
  CHILD_DONE,
  CHILD_CANCELED,
  CHILD_DUPLICATE,
  NESTED_TRACKER,
  GRANDCHILD_DONE,
  ARCHIVED_CHILD,
  ARCHIVED_GRANDCHILD,
  ARCHIVED_NESTED,
  ARCHIVED_NESTED_CHILD,
  CYCLE_TRACKER,
  CYCLE_ISSUE,
  SHARED_OUTER,
  SHARED_TRACKER,
  SHARED_ISSUE,
  BULK_TRACKER,
  ...BULK,
];

const snapIssue = (id: string, number: number, fields: Partial<IssueInsert> = {}): IssueInsert => ({
  id,
  organisationId: ORG,
  projectId: PROJECT,
  number,
  identifier: `SNAP-${number}`,
  title: `Snapshot ${number}`,
  summary: "Snapshot fixture",
  stateId: TODO,
  createdById: ADA,
  ...fields,
});

const foreignIssue = (
  id: string,
  number: number,
  fields: Partial<IssueInsert> = {},
): IssueInsert => ({
  id,
  organisationId: FOREIGN_ORG,
  projectId: FOREIGN_PROJECT,
  number,
  identifier: `FOR-${number}`,
  title: `Foreign ${number}`,
  summary: "Foreign fixture",
  stateId: FOREIGN_TODO,
  createdById: FRAN,
  ...fields,
});

type Fixture = {
  readonly organisations: Insert<typeof postgres.organisations>[];
  readonly fleets: Insert<typeof postgres.fleets>[];
  readonly ships: Insert<typeof postgres.ships>[];
  readonly users: Insert<typeof postgres.users>[];
  readonly projects: Insert<typeof postgres.projects>[];
  readonly states: Insert<typeof postgres.states>[];
  readonly labels: Insert<typeof postgres.labels>[];
  readonly issues: IssueInsert[];
  readonly parents: [child: string, parent: string][];
  readonly issueLabels: Insert<typeof postgres.issueLabels>[];
  readonly comments: Insert<typeof postgres.comments>[];
  readonly todos: Insert<typeof postgres.todos>[];
  readonly activity: Insert<typeof postgres.issueActivity>[];
  readonly relations: Insert<typeof postgres.issueRelations>[];
  readonly pullRequests: Insert<typeof postgres.pullRequests>[];
  readonly pullRequestLinks: Insert<typeof postgres.pullRequestLinks>[];
};

function fixture(): Fixture {
  return {
    organisations: [
      { id: ORG, provider: "dev", externalId: `snapshot-${ORG}` },
      { id: FOREIGN_ORG, provider: "dev", externalId: `snapshot-${FOREIGN_ORG}` },
    ],
    fleets: [{ id: FLEET, organisationId: ORG, slug: "alpha", name: "Alpha" }],
    ships: [{ id: SHIP, organisationId: ORG, fleetId: FLEET, name: "Zulu" }],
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
        id: CASSIE,
        organisationId: ORG,
        subject: `cassie-${CASSIE}@example.com`,
        ...agentNameValues({ name: "Cassie Captain" }),
        role: "member",
        active: true,
        agentRank: "captain",
        agentFleet: "legacy-fleet",
        agentShip: "Legacy Ship",
        agentFleetId: FLEET,
        agentShipId: SHIP,
        agentModel: "example-model",
        agentIrcNick: "cassie",
        username: "cassie",
        registeredById: ADA,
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
        key: "SNAP",
        name: "Snapshot",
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
        id: DONE,
        organisationId: ORG,
        projectId: PROJECT,
        name: "Done",
        type: "completed",
        position: 3,
        isDefault: false,
      },
      {
        id: CANCELED,
        organisationId: ORG,
        projectId: PROJECT,
        name: "Canceled",
        type: "canceled",
        position: 4,
        isDefault: false,
      },
      {
        id: DUPLICATE,
        organisationId: ORG,
        projectId: PROJECT,
        name: "Duplicate",
        type: "duplicate",
        position: 5,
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
      {
        id: FOREIGN_DONE,
        organisationId: FOREIGN_ORG,
        projectId: FOREIGN_PROJECT,
        name: "Done",
        type: "completed",
        position: 2,
        isDefault: false,
      },
    ],
    labels: [
      { id: ALPHA, organisationId: ORG, name: "alpha", color: "#2563eb", state: "active" },
      { id: BETA, organisationId: ORG, name: "beta", color: "#16a34a", state: "active" },
      { id: GAMMA, organisationId: ORG, name: "gamma", color: "#9333ea", state: "archived" },
      {
        id: FOREIGN_LABEL,
        organisationId: FOREIGN_ORG,
        name: "foreign",
        color: "#dc2626",
        state: "active",
      },
    ],
    issues: [
      snapIssue(ONE, 1, {
        assigneeId: CASSIE,
        ownerId: ADA,
        description: `Check with @[Dan](member:${DAN}).`,
      }),
      snapIssue(TWO, 2, { stateId: STARTED }),
      snapIssue(THREE, 3, { stateId: DONE }),
      snapIssue(FOUR, 4),
      snapIssue(FIVE, 5, { stateId: STARTED, archivedAt: ARCHIVED_AT, archivedById: ADA }),
      snapIssue(TRACKER, 10, { type: "tracker", stateId: STARTED }),
      snapIssue(CHILD_TODO, 11),
      snapIssue(CHILD_STARTED, 12, { stateId: STARTED }),
      snapIssue(CHILD_DONE, 13, { stateId: DONE }),
      snapIssue(CHILD_CANCELED, 14, { stateId: CANCELED }),
      snapIssue(CHILD_DUPLICATE, 15, { stateId: DUPLICATE }),
      snapIssue(NESTED_TRACKER, 16, { type: "tracker", stateId: STARTED }),
      snapIssue(GRANDCHILD_DONE, 17, { stateId: DONE }),
      snapIssue(ARCHIVED_CHILD, 18, {
        stateId: STARTED,
        archivedAt: ARCHIVED_AT,
        archivedById: ADA,
      }),
      snapIssue(ARCHIVED_GRANDCHILD, 19),
      snapIssue(ARCHIVED_NESTED, 22, {
        stateId: STARTED,
        archivedAt: ARCHIVED_AT,
        archivedById: ADA,
      }),
      snapIssue(ARCHIVED_NESTED_CHILD, 23),
      snapIssue(CYCLE_TRACKER, 20, { type: "tracker", stateId: STARTED }),
      snapIssue(CYCLE_ISSUE, 21, { stateId: STARTED }),
      snapIssue(SHARED_OUTER, 30, { type: "tracker", stateId: STARTED }),
      snapIssue(SHARED_TRACKER, 31, { type: "tracker", stateId: STARTED }),
      snapIssue(SHARED_ISSUE, 32),
      snapIssue(BULK_TRACKER, 40, { type: "tracker", stateId: STARTED }),
      ...BULK.map((id, index) => snapIssue(id, 41 + index)),
      foreignIssue(FOREIGN_TRACKER, 1, { type: "tracker", stateId: FOREIGN_TODO }),
      foreignIssue(FOREIGN_ISSUE, 2, { stateId: FOREIGN_DONE }),
    ],
    parents: [
      [CHILD_TODO, TRACKER],
      [CHILD_STARTED, TRACKER],
      [CHILD_DONE, TRACKER],
      [CHILD_CANCELED, TRACKER],
      [CHILD_DUPLICATE, TRACKER],
      [NESTED_TRACKER, TRACKER],
      [GRANDCHILD_DONE, NESTED_TRACKER],
      [ARCHIVED_NESTED, NESTED_TRACKER],
      [ARCHIVED_NESTED_CHILD, ARCHIVED_NESTED],
      [ARCHIVED_CHILD, TRACKER],
      [ARCHIVED_GRANDCHILD, ARCHIVED_CHILD],
      [CYCLE_TRACKER, CYCLE_ISSUE],
      [CYCLE_ISSUE, CYCLE_TRACKER],
      [SHARED_TRACKER, SHARED_OUTER],
      [SHARED_ISSUE, SHARED_TRACKER],
      ...BULK.map((id): [string, string] => [id, BULK_TRACKER]),
      [FOREIGN_ISSUE, FOREIGN_TRACKER],
    ],
    issueLabels: [
      { organisationId: ORG, issueId: ONE, labelId: ALPHA },
      { organisationId: ORG, issueId: ONE, labelId: GAMMA },
      { organisationId: ORG, issueId: TWO, labelId: BETA },
      { organisationId: FOREIGN_ORG, issueId: FOREIGN_ISSUE, labelId: FOREIGN_LABEL },
    ],
    comments: [
      { id: CM_ONE, organisationId: ORG, issueId: ONE, authorId: ADA, body: "First" },
      { id: CM_TWO, organisationId: ORG, issueId: ONE, authorId: BO, body: "Second" },
      {
        id: CM_DELETED,
        organisationId: ORG,
        issueId: ONE,
        authorId: BO,
        body: "Removed",
        deletedAt: T_TIE,
      },
      {
        id: CM_FOREIGN,
        organisationId: FOREIGN_ORG,
        issueId: FOREIGN_ISSUE,
        authorId: FRAN,
        body: "Foreign",
      },
    ],
    todos: [
      {
        id: TD_ONE,
        organisationId: ORG,
        issueId: ONE,
        text: "Done",
        position: 1,
        doneAt: T_TIE,
        doneById: ADA,
        createdById: ADA,
      },
      {
        id: TD_TWO,
        organisationId: ORG,
        issueId: ONE,
        text: "Open",
        position: 2,
        createdById: ADA,
      },
      {
        id: TD_THREE,
        organisationId: ORG,
        issueId: ONE,
        text: "Open again",
        position: 3,
        createdById: ADA,
      },
      {
        id: TD_FOREIGN,
        organisationId: FOREIGN_ORG,
        issueId: FOREIGN_ISSUE,
        text: "Foreign",
        position: 1,
        createdById: FRAN,
      },
    ],
    activity: [
      {
        id: E_OLD,
        organisationId: ORG,
        issueId: ONE,
        actorId: ADA,
        source: "rest",
        kind: "issue.created",
        data: {},
        createdAt: T_OLD,
      },
      {
        id: E_TIE_A,
        organisationId: ORG,
        issueId: ONE,
        actorId: ADA,
        source: "rest",
        kind: "comment.created",
        data: { commentId: CM_ONE },
        createdAt: T_TIE,
      },
      {
        id: E_TIE_B,
        organisationId: ORG,
        issueId: ONE,
        actorId: BO,
        source: "rest",
        kind: "issue.changed",
        data: { fields: ["title"] },
        createdAt: T_TIE,
      },
      {
        id: E_TWO,
        organisationId: ORG,
        issueId: TWO,
        actorId: ADA,
        source: "rest",
        kind: "issue.created",
        data: {},
        createdAt: T_TIE,
      },
      {
        id: E_FOREIGN,
        organisationId: FOREIGN_ORG,
        issueId: FOREIGN_ISSUE,
        actorId: FRAN,
        source: "rest",
        kind: "issue.created",
        data: {},
        createdAt: T_TIE,
      },
    ],
    relations: [
      { organisationId: ORG, sourceId: TWO, targetId: ONE, kind: "blocks" },
      { organisationId: ORG, sourceId: THREE, targetId: FOUR, kind: "blocks" },
      { organisationId: ORG, sourceId: FIVE, targetId: FOUR, kind: "blocks" },
      { organisationId: ORG, sourceId: TWO, targetId: THREE, kind: "relatedTo" },
    ],
    pullRequests: [
      {
        id: PR_OPEN,
        organisationId: ORG,
        repository: "example/snapshot",
        number: 1,
        title: "Open",
        state: "open",
        isDraft: false,
        headBranch: "snap-1",
        baseBranch: "main",
        githubUpdatedAt: SEEN_OPEN,
        lastObservedAt: SEEN_OPEN,
      },
      {
        id: PR_MERGED,
        organisationId: ORG,
        repository: "example/snapshot",
        number: 2,
        title: "Merged",
        state: "merged",
        isDraft: false,
        headBranch: "snap-2",
        baseBranch: "main",
        mergedAt: SEEN_MERGED,
        githubUpdatedAt: SEEN_MERGED,
        lastObservedAt: SEEN_MERGED,
      },
      {
        id: PR_CLOSED,
        organisationId: ORG,
        repository: "example/snapshot",
        number: 3,
        title: "Closed",
        state: "closed",
        isDraft: false,
        headBranch: "snap-3",
        baseBranch: "main",
        closedAt: SEEN_CLOSED,
        githubUpdatedAt: SEEN_CLOSED,
        lastObservedAt: SEEN_CLOSED,
      },
      {
        id: PR_FOREIGN,
        organisationId: FOREIGN_ORG,
        repository: "example/foreign",
        number: 1,
        title: "Foreign",
        state: "open",
        isDraft: false,
        headBranch: "foreign-1",
        baseBranch: "main",
        githubUpdatedAt: SEEN_OPEN,
        lastObservedAt: SEEN_OPEN,
      },
    ],
    pullRequestLinks: [
      {
        organisationId: ORG,
        issueId: ONE,
        pullRequestId: PR_OPEN,
        kind: "closes",
        sources: ["title"],
        active: true,
      },
      {
        organisationId: ORG,
        issueId: ONE,
        pullRequestId: PR_MERGED,
        kind: "mentions",
        sources: ["branch"],
        active: true,
      },
      {
        organisationId: ORG,
        issueId: ONE,
        pullRequestId: PR_CLOSED,
        kind: "closes",
        sources: ["title"],
        active: false,
      },
      {
        organisationId: ORG,
        issueId: TWO,
        pullRequestId: PR_CLOSED,
        kind: "closes",
        sources: ["title"],
        active: true,
      },
      {
        organisationId: FOREIGN_ORG,
        issueId: FOREIGN_ISSUE,
        pullRequestId: PR_FOREIGN,
        kind: "closes",
        sources: ["title"],
        active: true,
      },
    ],
  };
}

function seedPostgres(db: PgDatabase, f: Fixture) {
  return Effect.gen(function* () {
    yield* db.insert(postgres.organisations).values(f.organisations);
    yield* db.insert(postgres.fleets).values(f.fleets);
    yield* db.insert(postgres.ships).values(f.ships);
    yield* db.insert(postgres.users).values(f.users);
    yield* db.insert(postgres.projects).values(f.projects);
    yield* db.insert(postgres.states).values(f.states);
    yield* db.insert(postgres.labels).values(f.labels);
    yield* db.insert(postgres.issues).values(f.issues);
    yield* Effect.forEach(f.parents, ([child, parent]) =>
      db.update(postgres.issues).set({ parentId: parent }).where(eq(postgres.issues.id, child)),
    );
    yield* db.insert(postgres.issueLabels).values(f.issueLabels);
    yield* db.insert(postgres.comments).values(f.comments);
    yield* db.insert(postgres.todos).values(f.todos);
    yield* db.insert(postgres.issueActivity).values(f.activity);
    yield* db.insert(postgres.issueRelations).values(f.relations);
    yield* db.insert(postgres.pullRequests).values(f.pullRequests);
    yield* db.insert(postgres.pullRequestLinks).values(f.pullRequestLinks);
  });
}

function seedSqlite(db: SqliteDatabase, f: Fixture) {
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values(f.organisations);
    yield* db.insert(sqlite.fleets).values(f.fleets);
    yield* db
      .insert(sqlite.ships)
      .values(f.ships.map((ship) => ({ ...ship, ...shipNameValues(ship) })));
    yield* db.insert(sqlite.users).values(f.users);
    yield* db.insert(sqlite.projects).values(f.projects);
    yield* db
      .insert(sqlite.states)
      .values(f.states.map((state) => ({ ...state, ...workflowStateNameValues(state) })));
    yield* db.insert(sqlite.labels).values(f.labels);
    yield* db
      .insert(sqlite.issues)
      .values(f.issues.map((issue) => ({ ...issue, ...issueTextValues(issue) })));
    yield* Effect.forEach(f.parents, ([child, parent]) =>
      db.update(sqlite.issues).set({ parentId: parent }).where(eq(sqlite.issues.id, child)),
    );
    yield* db.insert(sqlite.issueLabels).values(f.issueLabels);
    yield* db.insert(sqlite.comments).values(f.comments);
    yield* db.insert(sqlite.todos).values(f.todos);
    yield* db.insert(sqlite.issueActivity).values(f.activity);
    yield* db.insert(sqlite.issueRelations).values(f.relations);
    yield* db.insert(sqlite.pullRequests).values(f.pullRequests);
    yield* db.insert(sqlite.pullRequestLinks).values(f.pullRequestLinks);
  });
}

type Backend = {
  readonly snapshot: (
    organisationId: string,
    ids: readonly string[],
    detail?: string,
  ) => Promise<IssueSnapshot>;
  readonly crossOrganisation: (
    organisationId: string,
    ids: readonly string[],
  ) => Promise<IssueSnapshot>;
  readonly close: () => Promise<void>;
};

const sample = (id: string, stateType: SnapshotStateType) => ({ id, stateType });

function defineScenarios(getBackend: () => Backend) {
  test("counts live comments and todos and takes the newest activity, with equal times ordered by ID", async () => {
    const { snapshot } = getBackend();
    const found = await snapshot(ORG, HOME_ISSUES);
    expect(found.commentsByIssue.get(ONE)).toBe(2);
    expect(found.commentsByIssue.has(TWO)).toBe(false);
    expect(found.todoCounts.get(ONE)).toEqual({ total: 3, done: 1 });
    expect(found.todoCounts.has(TWO)).toBe(false);
    expect(found.headByIssue.get(ONE)).toMatchObject({
      id: E_TIE_B,
      actorId: BO,
      kind: "issue.changed",
      createdAt: T_TIE,
      data: { fields: ["title"] },
    });
    expect(found.headByIssue.get(TWO)?.id).toBe(E_TWO);
    expect(found.headByIssue.has(THREE)).toBe(false);
  });

  test("labels follow name order, and blocks come only from open blockers", async () => {
    const { snapshot } = getBackend();
    const found = await snapshot(ORG, HOME_ISSUES);
    expect(found.labelsByIssue.get(ONE)?.map(({ label }) => label.id)).toEqual([ALPHA, GAMMA]);
    expect(found.labelsByIssue.get(ONE)?.[1]?.label.state).toBe("archived");
    expect(found.labelsByIssue.get(TWO)?.map(({ label }) => label.id)).toEqual([BETA]);
    expect([...found.blocked]).toEqual([ONE]);
  });

  test("linked pull requests count only active links, grouped by issue", async () => {
    const { snapshot } = getBackend();
    const found = await snapshot(ORG, HOME_ISSUES);
    expect(
      found.pullSummary
        .get(ONE)
        ?.map(({ kind, state, seen }) => `${kind}:${state}:${seen.toISOString()}`)
        .sort(),
    ).toEqual([
      `closes:open:${SEEN_OPEN.toISOString()}`,
      `mentions:merged:${SEEN_MERGED.toISOString()}`,
    ]);
    expect(found.pullSummary.get(TWO)).toMatchObject([{ kind: "closes", state: "closed" }]);
    expect(found.pullSummary.has(THREE)).toBe(false);
  });

  test("members come from rows and their detail, placed by fleet and ship names", async () => {
    const { snapshot } = getBackend();
    const detailed = await snapshot(ORG, HOME_ISSUES, ONE);
    expect(detailed.membersById.get(CASSIE)).toMatchObject({
      displayName: "Cassie Captain",
      agentFleet: "alpha",
      agentShip: "Zulu",
    });
    expect(detailed.membersById.get(BO)?.displayName).toBe("Bo");
    expect(detailed.membersById.has(DAN)).toBe(true);
    expect(detailed.membersById.has(FRAN)).toBe(false);
    const plain = await snapshot(ORG, HOME_ISSUES);
    expect(plain.membersById.has(DAN)).toBe(false);
  });

  test("tracker progress counts live descendants and leaves out archived subtrees", async () => {
    const { snapshot } = getBackend();
    const found = await snapshot(ORG, HOME_ISSUES);
    expect(found.progress.get(TRACKER)).toEqual({
      total: 4,
      done: 2,
      canceled: 1,
      duplicate: 1,
      sample: [
        sample(CHILD_TODO, "unstarted"),
        sample(CHILD_STARTED, "started"),
        sample(CHILD_DONE, "completed"),
        sample(CHILD_CANCELED, "canceled"),
        sample(CHILD_DUPLICATE, "duplicate"),
        sample(GRANDCHILD_DONE, "completed"),
      ],
      hasMore: false,
    });
    expect(found.progress.get(NESTED_TRACKER)).toEqual({
      total: 1,
      done: 1,
      canceled: 0,
      duplicate: 0,
      sample: [sample(GRANDCHILD_DONE, "completed")],
      hasMore: false,
    });
    expect(found.progress.has(ONE)).toBe(false);
  });

  test("cycles and shared descendants are counted along each root's own path", async () => {
    const { snapshot } = getBackend();
    const found = await snapshot(ORG, HOME_ISSUES);
    const cycle = {
      total: 1,
      done: 0,
      canceled: 0,
      duplicate: 0,
      sample: [sample(CYCLE_ISSUE, "started")],
      hasMore: false,
    };
    expect(found.progress.get(CYCLE_TRACKER)).toEqual(cycle);
    expect(found.progress.get(CYCLE_ISSUE)).toEqual(cycle);
    const shared = {
      total: 1,
      done: 0,
      canceled: 0,
      duplicate: 0,
      sample: [sample(SHARED_ISSUE, "unstarted")],
      hasMore: false,
    };
    expect(found.progress.get(SHARED_OUTER)).toEqual(shared);
    expect(found.progress.get(SHARED_TRACKER)).toEqual(shared);
  });

  test("progress samples stop at forty and count every live issue", async () => {
    const { snapshot } = getBackend();
    const found = await snapshot(ORG, HOME_ISSUES);
    expect(found.progress.get(BULK_TRACKER)).toEqual({
      total: 45,
      done: 0,
      canceled: 0,
      duplicate: 0,
      sample: BULK.slice(0, 40).map((id) => sample(id, "unstarted")),
      hasMore: true,
    });
  });

  test("another organisation's issues produce no facts for this organisation", async () => {
    const { snapshot, crossOrganisation } = getBackend();
    const own = await snapshot(FOREIGN_ORG, [FOREIGN_TRACKER, FOREIGN_ISSUE]);
    expect(own.labelsByIssue.get(FOREIGN_ISSUE)?.map(({ label }) => label.id)).toEqual([
      FOREIGN_LABEL,
    ]);
    expect(own.commentsByIssue.get(FOREIGN_ISSUE)).toBe(1);
    expect(own.todoCounts.get(FOREIGN_ISSUE)).toEqual({ total: 1, done: 0 });
    expect(own.headByIssue.get(FOREIGN_ISSUE)?.id).toBe(E_FOREIGN);
    expect(own.pullSummary.get(FOREIGN_ISSUE)).toHaveLength(1);
    expect(own.progress.get(FOREIGN_TRACKER)).toEqual({
      total: 1,
      done: 1,
      canceled: 0,
      duplicate: 0,
      sample: [sample(FOREIGN_ISSUE, "completed")],
      hasMore: false,
    });
    expect(own.membersById.has(FRAN)).toBe(true);

    const foreign = await crossOrganisation(ORG, [FOREIGN_TRACKER, FOREIGN_ISSUE]);
    expect(foreign.labelsByIssue.size).toBe(0);
    expect(foreign.commentsByIssue.size).toBe(0);
    expect(foreign.todoCounts.size).toBe(0);
    expect(foreign.headByIssue.size).toBe(0);
    expect(foreign.blocked.size).toBe(0);
    expect(foreign.pullSummary.size).toBe(0);
    expect(foreign.progress.size).toBe(0);
    expect(foreign.membersById.size).toBe(0);
  });
}

function sqliteBackend(): Promise<Backend> {
  return isolatedSqliteDatabase().then(async ({ path, drop }) => {
    const f = fixture();
    const run = <A>(use: (db: SqliteDatabase) => Effect.Effect<A, unknown, Scope.Scope>) =>
      Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(path), use)));
    await run((db) => seedSqlite(db, f));
    const rowsWhere = (organisationId: string | null, ids: readonly string[]): SQL | undefined =>
      organisationId === null
        ? inArray(sqlite.issues.id, ids)
        : and(eq(sqlite.issues.organisationId, organisationId), inArray(sqlite.issues.id, ids));
    const snapshotWith = (
      organisationId: string,
      scope: string | null,
      ids: readonly string[],
      detail?: string,
    ) =>
      run((db) =>
        sqliteReadSnapshot(
          db.transaction((tx) =>
            Effect.gen(function* () {
              const rows = yield* tx.select().from(sqlite.issues).where(rowsWhere(scope, ids));
              const detailRow = rows.find(({ id }) => id === detail);
              const snapshotRows: SnapshotRow[] = rows.map((issue) => ({ issue }));
              const [member] = yield* tx
                .select()
                .from(sqlite.users)
                .where(eq(sqlite.users.id, organisationId === ORG ? ADA : FRAN));
              return yield* issueSnapshotSqlite(
                tx,
                member!,
                snapshotRows,
                detailRow ? { issue: detailRow } : undefined,
                null,
              );
            }),
          ),
        ),
      );
    return {
      snapshot: (organisationId, ids, detail) =>
        snapshotWith(organisationId, organisationId, ids, detail),
      crossOrganisation: (organisationId, ids) => snapshotWith(organisationId, null, ids),
      close: drop,
    };
  });
}

function postgresBackend(): Promise<
  Backend & { readonly caller: (ids: readonly string[]) => Promise<IssueDtos> }
> {
  return isolatedDatabase("issue_snapshot").then(async (database) => {
    const f = fixture();
    const layer = databaseLayer(database.url, 2);
    const run = <A>(use: (db: PgDatabase) => Effect.Effect<A, unknown>) =>
      Effect.runPromise(Effect.flatMap(Database, use).pipe(Effect.provide(layer)));
    await run((db) => seedPostgres(db, f));
    const memberRow = (db: PgDatabase, id: string) =>
      Effect.map(
        db.select().from(postgres.users).where(eq(postgres.users.id, id)),
        ([row]) => row!,
      );
    const snapshotWith = (
      organisationId: string,
      scope: string | null,
      ids: readonly string[],
      detail?: string,
    ) =>
      run((db) =>
        db.transaction(
          (tx) =>
            Effect.gen(function* () {
              const member: Member = yield* memberRow(tx, organisationId === ORG ? ADA : FRAN);
              const rows = yield* tx
                .select()
                .from(postgres.issues)
                .where(
                  scope === null
                    ? inArray(postgres.issues.id, ids)
                    : and(
                        eq(postgres.issues.organisationId, scope),
                        inArray(postgres.issues.id, ids),
                      ),
                );
              const detailRow = rows.find(({ id }) => id === detail);
              const snapshotRows: SnapshotRow[] = rows.map((issue) => ({ issue }));
              return yield* issueSnapshotPostgres(
                tx,
                member,
                snapshotRows,
                detailRow ? { issue: detailRow } : undefined,
                null,
              );
            }),
          { isolationLevel: "repeatable read", accessMode: "read only" },
        ),
      );
    return {
      snapshot: (organisationId, ids, detail) =>
        snapshotWith(organisationId, organisationId, ids, detail),
      crossOrganisation: (organisationId, ids) => snapshotWith(organisationId, null, ids),
      caller: (ids) =>
        run((db) => Effect.flatMap(memberRow(db, ADA), (member) => issueRowsById(db, member, ids))),
      close: () => database.drop(),
    };
  });
}

describe("SQLite issue snapshot facts", () => {
  let backend: Backend;

  beforeAll(async () => {
    backend = await sqliteBackend();
  });

  afterAll(async () => {
    await backend.close();
  });

  defineScenarios(() => backend);
});

describe.skipIf(!testDatabase)("PostgreSQL issue snapshot facts", () => {
  let backend: Awaited<ReturnType<typeof postgresBackend>>;

  beforeAll(async () => {
    backend = await postgresBackend();
  });

  afterAll(async () => {
    await backend.close();
  });

  defineScenarios(() => backend);

  test("the caller's DTOs carry the same snapshot facts", async () => {
    const [one, tracker] = await backend.caller([ONE, TRACKER]);
    expect(one).toMatchObject({
      commentCount: 2,
      todoCounts: { total: 3, done: 1 },
      labels: [{ name: "alpha" }, { name: "gamma" }],
      blocked: true,
      lastActivity: { id: E_TIE_B },
      pullRequestSummary: { total: 2, open: 1, merged: 1, closingPending: 1 },
    });
    expect(tracker?.progress).toMatchObject({ total: 4, done: 2 });
    expect(tracker?.progress?.sample.map(({ id }) => id)).toEqual([
      CHILD_TODO,
      CHILD_STARTED,
      CHILD_DONE,
      CHILD_CANCELED,
      CHILD_DUPLICATE,
      GRANDCHILD_DONE,
    ]);
  });
});
