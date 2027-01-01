import { agentNameValues } from "../src/db/sqlite-agent-name";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import type { SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { GroupQuery, IssueQuery } from "../src/issue-contract";
import { projectProgress, countIssuesPostgres, groupIssues, listIssues } from "../src/issues";
import type { IssueFilter } from "../src/issue-filter";
import type { Member } from "../src/identity";
import * as postgres from "../src/schema";
import {
  projectProgressSqlite,
  countIssuesSqlite,
  groupIssuesSqlite,
  listIssuesSqlite,
} from "../src/stores/issue-list/sqlite";
import { issueConditions } from "../src/issue-filter";
import { issueConditionsSqlite } from "../src/stores/issue-list/filter";
import { boundedIssueCount } from "../src/stores/issue-list/query";
import { today } from "../src/validation";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

const T0 = Date.UTC(2026, 10, 1);
const at = (minutes: number) => new Date(T0 + minutes * 60_000);
const since = (minutes: number) =>
  Schema.decodeUnknownSync(Schema.DateTimeUtcFromString)(at(minutes).toISOString());
// The letters keep each ID distinct from its upper-case form, so the case tests compare real UUIDs.
const uuid = (n: number) =>
  `00000000-0000-4000-8000-${(0xaaaa0000 + n).toString(16).padStart(12, "0")}`;
const ownId = (number: number) => uuid(100 + number);
const otherId = (number: number) => uuid(200 + number);

const ids = {
  org: uuid(1),
  foreignOrg: uuid(2),
  ada: uuid(10),
  grace: uuid(11),
  bot: uuid(12),
  zed: uuid(13),
  own: uuid(20),
  alt: uuid(21),
  old: uuid(22),
  foreignProject: uuid(23),
  milestone: uuid(60),
  states: {
    triage: uuid(30),
    backlog: uuid(31),
    todo: uuid(32),
    blocked: uuid(33),
    doing: uuid(34),
    review: uuid(35),
    done: uuid(36),
    canceled: uuid(37),
    duplicate: uuid(38),
    altBacklog: uuid(40),
    altDoing: uuid(41),
    oldBacklog: uuid(42),
    foreign: uuid(43),
  },
  cycles: {
    c1: uuid(50),
    c2: uuid(51),
    c3: uuid(52),
    c4: uuid(53),
    c5: uuid(54),
    a1: uuid(55),
    a2: uuid(56),
  },
  labels: { bug: uuid(70), frontend: uuid(71) },
};

type IssueRow = typeof postgres.issues.$inferInsert;
type IssueFields = Partial<IssueRow> & Pick<IssueRow, "title" | "summary">;

function issue(
  id: string,
  organisationId: string,
  key: string,
  number: number,
  projectId: string,
  stateId: string,
  fields: IssueFields,
): IssueRow {
  return {
    id,
    organisationId,
    projectId,
    stateId,
    number,
    projectRank: number,
    subIssueRank: fields.parentId ? number : null,
    identifier: `${key}-${number}`,
    createdById: ids.ada,
    createdAt: at(number),
    updatedAt: at(number),
    lastActivityAt: at(number),
    ...fields,
  };
}

const projectRow = (
  id: string,
  organisationId: string,
  key: string,
  leadId: string,
  defaultStateId: string,
) => ({
  id,
  organisationId,
  key,
  name: `${key} project`,
  leadId,
  createdByUserId: leadId,
  defaultStateId,
});

const stateRow = (
  id: string,
  organisationId: string,
  projectId: string,
  name: string,
  type: (typeof sqlite.stateTypes)[number],
  position: number,
  isDefault = false,
) => ({ id, organisationId, projectId, name, type, position, isDefault });

const cycleRow = (
  id: string,
  organisationId: string,
  projectId: string,
  number: number,
  state: "current" | "upcoming" | "closed",
) => ({
  id,
  organisationId,
  projectId,
  number,
  state,
  startDate: "2026-11-01",
  endDate: "2026-11-14",
});

function fixture() {
  const dueToday = today();
  const own = (number: number, stateId: string, fields: IssueFields) =>
    issue(ownId(number), ids.org, "OWN", number, ids.own, stateId, fields);
  return {
    organisations: [
      { id: ids.org, externalId: ids.org, provider: "dev" as const },
      { id: ids.foreignOrg, externalId: ids.foreignOrg, provider: "dev" as const },
    ],
    users: [
      { id: ids.ada, organisationId: ids.org, subject: "ada", displayName: "Ada" },
      { id: ids.grace, organisationId: ids.org, subject: "grace", displayName: "Grace" },
      {
        id: ids.bot,
        organisationId: ids.org,
        subject: "bot",
        ...agentNameValues({ name: "Bot" }),
        agentRank: "captain" as const,
        agentFleet: "fleet-a",
        agentModel: "test-model",
        agentIrcNick: "bot",
        username: "bot",
        registeredById: ids.ada,
      },
      { id: ids.zed, organisationId: ids.foreignOrg, subject: "zed", displayName: "Zed" },
    ],
    projects: [
      projectRow(ids.own, ids.org, "OWN", ids.ada, ids.states.backlog),
      projectRow(ids.alt, ids.org, "ALT", ids.ada, ids.states.altBacklog),
      {
        ...projectRow(ids.old, ids.org, "OLD", ids.ada, ids.states.oldBacklog),
        archivedAt: at(0),
        archivedByUserId: ids.ada,
      },
      projectRow(ids.foreignProject, ids.foreignOrg, "FOR", ids.zed, ids.states.foreign),
    ],
    states: [
      stateRow(ids.states.triage, ids.org, ids.own, "Triage", "triage", 0),
      stateRow(ids.states.backlog, ids.org, ids.own, "Backlog", "backlog", 0, true),
      stateRow(ids.states.todo, ids.org, ids.own, "Todo", "unstarted", 0),
      stateRow(ids.states.blocked, ids.org, ids.own, "Blocked", "unstarted", 1),
      stateRow(ids.states.doing, ids.org, ids.own, "In Progress", "started", 0),
      stateRow(ids.states.review, ids.org, ids.own, "Prüfung", "started", 1),
      stateRow(ids.states.done, ids.org, ids.own, "Done", "completed", 0),
      stateRow(ids.states.canceled, ids.org, ids.own, "Canceled", "canceled", 0),
      stateRow(ids.states.duplicate, ids.org, ids.own, "Duplicate", "duplicate", 0),
      stateRow(ids.states.altBacklog, ids.org, ids.alt, "Backlog", "backlog", 0, true),
      stateRow(ids.states.altDoing, ids.org, ids.alt, "In Progress", "started", 0),
      stateRow(ids.states.oldBacklog, ids.org, ids.old, "Backlog", "backlog", 0, true),
      stateRow(ids.states.foreign, ids.foreignOrg, ids.foreignProject, "Doing", "started", 0, true),
    ],
    cycles: [
      cycleRow(ids.cycles.c1, ids.org, ids.own, 1, "closed"),
      cycleRow(ids.cycles.c2, ids.org, ids.own, 2, "closed"),
      cycleRow(ids.cycles.c3, ids.org, ids.own, 3, "current"),
      cycleRow(ids.cycles.c4, ids.org, ids.own, 4, "upcoming"),
      cycleRow(ids.cycles.c5, ids.org, ids.own, 5, "upcoming"),
      cycleRow(ids.cycles.a1, ids.org, ids.alt, 1, "closed"),
      cycleRow(ids.cycles.a2, ids.org, ids.alt, 2, "upcoming"),
    ],
    milestones: [
      { id: ids.milestone, organisationId: ids.org, projectId: ids.own, name: "Launch" },
    ],
    labels: [
      { id: ids.labels.bug, organisationId: ids.org, name: "bug", color: "#d73a4a" },
      { id: ids.labels.frontend, organisationId: ids.org, name: "frontend", color: "#0e8a16" },
    ],
    issues: [
      own(1, ids.states.backlog, {
        title: "Login redirect loop",
        summary: "Users bounce between pages",
        assigneeId: ids.ada,
        priority: 2,
        cycleId: ids.cycles.c3,
        milestoneId: ids.milestone,
      }),
      own(2, ids.states.todo, {
        title: "Ångström export",
        summary: "Résumé files",
        description: "Plain notes for İZMİR ΟΣ \u{10400}",
        assigneeId: ids.grace,
        ownerId: ids.ada,
        cycleId: ids.cycles.c4,
        dueDate: dueToday,
        parentId: ownId(1),
      }),
      own(3, ids.states.doing, {
        title: "100% coverage",
        summary: "Tests for the 100% rule",
        description: "Use a_b_c naming",
        assigneeId: ids.bot,
        priority: 1,
        dueDate: "2000-01-01",
      }),
      own(4, ids.states.review, {
        type: "tracker",
        title: "Prüfung schedule",
        summary: "Dates",
        description: "Contains the needle here",
        ownerId: ids.ada,
        priority: 3,
        cycleId: ids.cycles.c2,
        milestoneId: ids.milestone,
        dueDate: "2999-12-31",
      }),
      own(5, ids.states.done, {
        title: "Archived note",
        summary: "Old note",
        archivedAt: at(5),
        archivedById: ids.ada,
      }),
      own(6, ids.states.todo, {
        title: "Child of archived",
        summary: "Has an archived parent",
        priority: 2,
        parentId: ownId(5),
      }),
      own(7, ids.states.backlog, {
        title: "Agent ready task",
        summary: "No assignee yet",
        readyForAgents: true,
        createdById: ids.bot,
      }),
      own(8, ids.states.canceled, { title: "Canceled plan", summary: "Dropped", priority: 4 }),
      own(9, ids.states.duplicate, {
        title: "Duplicate of login",
        summary: "Dupe",
        assigneeId: ids.ada,
        priority: 2,
      }),
      own(10, ids.states.triage, {
        title: "Triage inbox",
        summary: "Needs sorting",
        ownerId: ids.ada,
        priority: 1,
      }),
      own(11, ids.states.backlog, { title: "Cycle one", summary: "Loop" }),
      own(12, ids.states.backlog, { title: "Cycle two", summary: "Loop" }),
      own(13, ids.states.done, {
        title: "Shipped docs",
        summary: "Released notes",
        priority: 3,
        completedAt: at(13),
      }),
      own(14, ids.states.todo, {
        title: "Later cycle work",
        summary: "Planned ahead",
        priority: 2,
        cycleId: ids.cycles.c5,
      }),
      own(15, ids.states.todo, {
        title: "Earlier cycle work",
        summary: "Carried over",
        priority: 2,
        cycleId: ids.cycles.c1,
        createdAt: at(14),
        updatedAt: at(14),
        lastActivityAt: at(14),
      }),
      issue(otherId(101), ids.org, "ALT", 101, ids.alt, ids.states.altDoing, {
        title: "Alt login page",
        projectRank: 15, // Shares OWN-15's rank but has a larger UUID.
        summary: "Login in alt project",
        assigneeId: ids.ada,
        priority: 1,
        cycleId: ids.cycles.a2,
      }),
      issue(otherId(102), ids.org, "ALT", 102, ids.alt, ids.states.altBacklog, {
        title: "Alt closed work",
        summary: "Shipped earlier",
        priority: 0,
        cycleId: ids.cycles.a1,
      }),
      issue(otherId(201), ids.org, "OLD", 201, ids.old, ids.states.oldBacklog, {
        title: "Old login",
        summary: "Archived project",
        priority: 0,
      }),
      issue(uuid(501), ids.foreignOrg, "FOR", 1, ids.foreignProject, ids.states.foreign, {
        title: "Login redirect loop",
        summary: "Foreign login",
        assigneeId: ids.zed,
        createdById: ids.zed,
      }),
    ],
    cycleParents: [
      { id: ownId(11), parentId: ownId(12) },
      { id: ownId(12), parentId: ownId(11) },
    ],
    labelLinks: [
      { organisationId: ids.org, issueId: ownId(1), labelId: ids.labels.bug },
      { organisationId: ids.org, issueId: ownId(9), labelId: ids.labels.bug },
      { organisationId: ids.org, issueId: ownId(3), labelId: ids.labels.frontend },
    ],
    subscriptions: [
      { organisationId: ids.org, issueId: ownId(1), userId: ids.ada, subscribed: true },
      { organisationId: ids.org, issueId: ownId(4), userId: ids.ada, subscribed: true },
      { organisationId: ids.org, issueId: ownId(2), userId: ids.ada, subscribed: false },
    ],
  };
}

type Fixture = ReturnType<typeof fixture>;

function insertSqlite(db: SqliteDatabase, data: Fixture) {
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values(data.organisations);
    yield* db.insert(sqlite.users).values(data.users);
    yield* db.insert(sqlite.projects).values(data.projects);
    yield* db
      .insert(sqlite.states)
      .values(data.states.map((row) => ({ ...row, ...workflowStateNameValues(row) })));
    yield* db.insert(sqlite.cycles).values(data.cycles);
    yield* db.insert(sqlite.milestones).values(data.milestones);
    yield* db.insert(sqlite.labels).values(data.labels);
    yield* db
      .insert(sqlite.issues)
      .values(data.issues.map((row) => ({ ...row, ...issueTextValues(row) })));
    for (const { id, parentId } of data.cycleParents)
      yield* db.update(sqlite.issues).set({ parentId }).where(eq(sqlite.issues.id, id));
    yield* db.insert(sqlite.issueLabels).values(data.labelLinks);
    yield* db.insert(sqlite.issueSubscriptions).values(data.subscriptions);
  });
}

function insertPostgres(data: Fixture) {
  return Effect.gen(function* () {
    const db = yield* Database;
    yield* db.insert(postgres.organisations).values(data.organisations);
    const users = yield* db.insert(postgres.users).values(data.users).returning();
    yield* db.insert(postgres.projects).values(data.projects);
    yield* db.insert(postgres.states).values(data.states);
    yield* db.insert(postgres.cycles).values(data.cycles);
    yield* db.insert(postgres.milestones).values(data.milestones);
    yield* db.insert(postgres.labels).values(data.labels);
    yield* db.insert(postgres.issues).values(data.issues);
    for (const { id, parentId } of data.cycleParents)
      yield* db.update(postgres.issues).set({ parentId }).where(eq(postgres.issues.id, id));
    yield* db.insert(postgres.issueLabels).values(data.labelLinks);
    yield* db.insert(postgres.issueSubscriptions).values(data.subscriptions);
    return users.find((user) => user.id === ids.ada)!;
  });
}

type Page = { items: readonly { identifier: string }[]; nextCursor: string | null };
type Groups = {
  groups: readonly {
    stateId: string | null;
    stateType: string;
    count: number;
    items: readonly { identifier: string }[];
    nextCursor: string | null;
  }[];
};
type Engine = {
  progress: (
    keys: string[],
  ) => Effect.Effect<{ items: readonly { key: string; done: number; total: number }[] }, unknown>;
  count: (filters: IssueFilter) => Effect.Effect<number, unknown>;
  list: (query: typeof IssueQuery.Type) => Effect.Effect<Page, unknown>;
  group: (query: typeof GroupQuery.Type) => Effect.Effect<Groups, unknown>;
};

const sqliteEngine = (db: SqliteDatabase, member: Member): Engine => ({
  progress: (keys) => projectProgressSqlite(db, member, keys),
  count: (filters) => countIssuesSqlite(db, member, filters),
  list: (query) => listIssuesSqlite(db, member, query),
  group: (query) => groupIssuesSqlite(db, member, query),
});

const postgresEngine = (db: (typeof Database)["Service"], member: Member): Engine => ({
  progress: (keys) =>
    projectProgress(member, keys).pipe(
      Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
    ),
  count: (filters) => countIssuesPostgres(db, member, filters),
  list: (query) =>
    listIssues(member, query).pipe(
      Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
    ),
  group: (query) =>
    groupIssues(member, query).pipe(
      Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
    ),
});

const failed = (status: number, detail: string) => ({ error: { status, detail } });
const failure = (error: unknown) => {
  const { status, detail } = error as { status: number; detail: string };
  return failed(status, detail);
};
const outcome = <A>(effect: Effect.Effect<A, unknown>, view: (value: A) => unknown) =>
  effect.pipe(
    Effect.map(view),
    Effect.catch((error) => Effect.succeed(failure(error))),
  );

const identifiers = (page: Page) => page.items.map(({ identifier }) => identifier);
const groupViews = (names: ReadonlyMap<string, string>) => (page: Groups) =>
  page.groups.map((group) => [
    group.stateId === null ? group.stateType : names.get(group.stateId),
    group.count,
    group.items.map(({ identifier }) => identifier),
    group.nextCursor !== null,
  ]);

const orders = ["manual", "priority", "created", "activity"] as const;

const unplanned = [
  "OWN-3",
  "OWN-6",
  "OWN-7",
  "OWN-8",
  "OWN-9",
  "OWN-10",
  "OWN-11",
  "OWN-12",
  "OWN-13",
];
const cycleCases: [tokens: string[], all: string[], inProject?: string[]][] = [
  [["none"], unplanned],
  [["unplanned"], unplanned],
  [["current"], ["OWN-1"]],
  [["next"], ["OWN-2", "ALT-101"], ["OWN-2"]],
  [["previous"], ["OWN-4", "ALT-102"]],
  [[ids.cycles.c3], ["OWN-1"]],
  [[ids.cycles.a2], ["ALT-101"]],
  [[ids.cycles.c3.toUpperCase()], []],
  [["1"], [], ["OWN-15"]],
  [["01"], [], []],
  [["unknown"], []],
  [
    ["none", "unplanned", "current", "next", "previous", ids.cycles.c1, "5"],
    ["OWN-1", "OWN-2", "OWN-3", "OWN-4", ...unplanned.slice(1), "OWN-15", "ALT-101", "ALT-102"],
    ["OWN-1", "OWN-2", "OWN-3", "OWN-4", ...unplanned.slice(1), "OWN-14", "OWN-15"],
  ],
];

const listCases: { name: string; query: typeof IssueQuery.Type; expected: unknown }[] = [
  {
    name: "visible issues in manual order",
    query: { order: "manual" },
    expected: [
      "OWN-1",
      "OWN-2",
      "OWN-3",
      "OWN-4",
      "OWN-6",
      "OWN-7",
      "OWN-8",
      "OWN-9",
      "OWN-10",
      "OWN-11",
      "OWN-12",
      "OWN-13",
      "OWN-14",
      "OWN-15",
      "ALT-101",
      "ALT-102",
    ],
  },
  {
    name: "archived issues and projects when included",
    query: { order: "manual", includeArchived: true },
    expected: [
      "OWN-1",
      "OWN-2",
      "OWN-3",
      "OWN-4",
      "OWN-5",
      "OWN-6",
      "OWN-7",
      "OWN-8",
      "OWN-9",
      "OWN-10",
      "OWN-11",
      "OWN-12",
      "OWN-13",
      "OWN-14",
      "OWN-15",
      "ALT-101",
      "ALT-102",
      "OLD-201",
    ],
  },
  {
    name: "search trims and folds ASCII case",
    query: { order: "manual", q: "  LOGIN " },
    expected: ["OWN-1", "OWN-9", "ALT-101"],
  },
  {
    name: "archived project search when included",
    query: { order: "manual", q: "login", includeArchived: true },
    expected: ["OWN-1", "OWN-9", "ALT-101", "OLD-201"],
  },
  {
    name: "Unicode search folds the query and the stored title",
    query: { order: "manual", q: "ÅNGSTRÖM" },
    expected: ["OWN-2"],
  },
  {
    name: "Unicode search matches inside a word",
    query: { order: "manual", q: "ström" },
    expected: ["OWN-2"],
  },
  {
    name: "ASCII o does not match a Unicode letter",
    query: { order: "manual", q: "strom" },
    expected: [],
  },
  {
    name: "ASCII spelling does not match accented text",
    query: { order: "manual", q: "angstrom" },
    expected: [],
  },
  {
    name: "accented summary folds case",
    query: { order: "manual", q: "RÉSUMÉ" },
    expected: ["OWN-2"],
  },
  {
    name: "ASCII search matches a dotted capital I",
    query: { order: "manual", q: "izmir" },
    expected: ["OWN-2"],
  },
  {
    name: "description search folds sigma and a supplementary character one scalar at a time",
    query: { order: "manual", q: "οσ \u{10428}" },
    expected: ["OWN-2"],
  },
  { name: "percent is literal", query: { order: "manual", q: "%" }, expected: ["OWN-3"] },
  { name: "underscore is literal", query: { order: "manual", q: "_" }, expected: ["OWN-3"] },
  {
    name: "identifier search is a substring",
    query: { order: "manual", q: "own-1" },
    expected: ["OWN-1", "OWN-10", "OWN-11", "OWN-12", "OWN-13", "OWN-14", "OWN-15"],
  },
  {
    name: "identifier search folds case",
    query: { order: "manual", q: "OWN-3" },
    expected: ["OWN-3"],
  },
  {
    name: "search does not join separate fields",
    query: { order: "manual", q: "inbox needs" },
    expected: [],
  },
  { name: "description is searched", query: { order: "manual", q: "needle" }, expected: ["OWN-4"] },
  {
    name: "foreign organisation issues are excluded from search",
    query: { order: "manual", q: "login redirect" },
    expected: ["OWN-1"],
  },
  {
    name: "assignee me",
    query: { order: "manual", assignee: ["me"] },
    expected: ["OWN-1", "OWN-9", "ALT-101"],
  },
  {
    name: "uppercase assignee id is compared as text",
    query: { order: "manual", assignee: [ids.ada.toUpperCase()] },
    expected: [],
  },
  {
    name: "unassigned issues",
    query: { order: "manual", assignee: ["none"] },
    expected: [
      "OWN-4",
      "OWN-6",
      "OWN-7",
      "OWN-8",
      "OWN-10",
      "OWN-11",
      "OWN-12",
      "OWN-13",
      "OWN-14",
      "OWN-15",
      "ALT-102",
    ],
  },
  {
    name: "agent assignee kind",
    query: { order: "manual", assigneeKind: "agent" },
    expected: ["OWN-3"],
  },
  {
    name: "human assignee kind",
    query: { order: "manual", assigneeKind: "human" },
    expected: ["OWN-1", "OWN-2", "OWN-9", "ALT-101"],
  },
  {
    name: "owner me",
    query: { order: "manual", owner: ["me"] },
    expected: ["OWN-2", "OWN-4", "OWN-10"],
  },
  {
    name: "assigned or owned by me",
    query: { order: "manual", assignee: ["me"], includeOwned: true },
    expected: ["OWN-1", "OWN-2", "OWN-4", "OWN-9", "OWN-10", "ALT-101"],
  },
  { name: "creator id", query: { order: "manual", creator: [ids.bot] }, expected: ["OWN-7"] },
  {
    name: "ready for agents",
    query: { order: "manual", readyForAgents: true },
    expected: ["OWN-7"],
  },
  {
    name: "project key",
    query: { order: "manual", project: "own" },
    expected: [
      "OWN-1",
      "OWN-2",
      "OWN-3",
      "OWN-4",
      "OWN-6",
      "OWN-7",
      "OWN-8",
      "OWN-9",
      "OWN-10",
      "OWN-11",
      "OWN-12",
      "OWN-13",
      "OWN-14",
      "OWN-15",
    ],
  },
  {
    name: "project id in uppercase",
    query: { order: "manual", project: ids.alt.toUpperCase() },
    expected: ["ALT-101", "ALT-102"],
  },
  {
    name: "project ids compare as UUIDs",
    query: { order: "manual", projectIds: [ids.alt.toUpperCase()] },
    expected: ["ALT-101", "ALT-102"],
  },
  { name: "archived project is hidden", query: { order: "manual", project: "old" }, expected: [] },
  {
    name: "archived project when included",
    query: { order: "manual", project: "old", includeArchived: true },
    expected: ["OLD-201"],
  },
  {
    name: "unknown project key",
    query: { order: "manual", project: "NOPE" },
    expected: failed(404, "Project not found."),
  },
  {
    name: "foreign project key",
    query: { order: "manual", project: "FOR" },
    expected: failed(404, "Project not found."),
  },
  {
    name: "foreign project ids",
    query: { order: "manual", projectIds: [ids.foreignProject] },
    expected: [],
  },
  {
    name: "started state type",
    query: { order: "manual", stateType: ["started"] },
    expected: ["OWN-3", "OWN-4", "ALT-101"],
  },
  { name: "state id", query: { order: "manual", stateId: ids.states.doing }, expected: ["OWN-3"] },
  {
    name: "state id in uppercase",
    query: { order: "manual", stateId: ids.states.doing.toUpperCase() },
    expected: ["OWN-3"],
  },
  {
    name: "state reference by id",
    query: { order: "manual", state: [ids.states.doing] },
    expected: ["OWN-3"],
  },
  {
    name: "state reference by uppercase id",
    query: { order: "manual", state: [ids.states.doing.toUpperCase()] },
    expected: [],
  },
  {
    name: "state name folds case",
    query: { order: "manual", state: ["IN PROGRESS"] },
    expected: ["OWN-3", "ALT-101"],
  },
  {
    name: "state name with Unicode",
    query: { order: "manual", state: ["PRÜFUNG"] },
    expected: ["OWN-4"],
  },
  {
    name: "state name across projects",
    query: { order: "manual", state: ["Backlog"] },
    expected: ["OWN-1", "OWN-7", "OWN-11", "OWN-12", "ALT-102"],
  },
  {
    name: "completed state type",
    query: { order: "manual", stateType: ["completed"] },
    expected: ["OWN-13"],
  },
  {
    name: "milestone id",
    query: { order: "manual", milestone: [ids.milestone] },
    expected: ["OWN-1", "OWN-4"],
  },
  {
    name: "milestone id in uppercase",
    query: { order: "manual", milestone: [ids.milestone.toUpperCase()] },
    expected: [],
  },
  {
    name: "milestone none",
    query: { order: "manual", milestone: ["none"] },
    expected: [
      "OWN-2",
      "OWN-3",
      "OWN-6",
      "OWN-7",
      "OWN-8",
      "OWN-9",
      "OWN-10",
      "OWN-11",
      "OWN-12",
      "OWN-13",
      "OWN-14",
      "OWN-15",
      "ALT-101",
      "ALT-102",
    ],
  },
  ...cycleCases.map(([cycle, expected]) => ({
    name: `cycles ${cycle}`,
    query: { order: "manual" as const, cycle },
    expected,
  })),
  ...cycleCases.flatMap(([cycle, , expected]) =>
    expected
      ? {
          name: `cycles ${cycle} within a project`,
          query: { order: "manual" as const, cycle, project: "own" },
          expected,
        }
      : [],
  ),
  {
    name: "subscribed issues",
    query: { order: "manual", subscribed: true },
    expected: ["OWN-1", "OWN-4"],
  },
  {
    name: "unsubscribed issues",
    query: { order: "manual", subscribed: false },
    expected: [
      "OWN-2",
      "OWN-3",
      "OWN-6",
      "OWN-7",
      "OWN-8",
      "OWN-9",
      "OWN-10",
      "OWN-11",
      "OWN-12",
      "OWN-13",
      "OWN-14",
      "OWN-15",
      "ALT-101",
      "ALT-102",
    ],
  },
  {
    name: "label id in uppercase",
    query: { order: "manual", label: [ids.labels.bug.toUpperCase()] },
    expected: ["OWN-1", "OWN-9"],
  },
  { name: "tracker type", query: { order: "manual", type: "tracker" }, expected: ["OWN-4"] },
  {
    name: "priority two",
    query: { order: "manual", priority: [2] },
    expected: ["OWN-1", "OWN-6", "OWN-9", "OWN-14", "OWN-15"],
  },
  {
    name: "priority zero",
    query: { order: "manual", priority: [0] },
    expected: ["OWN-2", "OWN-7", "OWN-11", "OWN-12", "ALT-102"],
  },
  { name: "overdue", query: { order: "manual", due: "overdue" }, expected: ["OWN-3"] },
  { name: "due this week", query: { order: "manual", due: "thisWeek" }, expected: ["OWN-2"] },
  {
    name: "no due date",
    query: { order: "manual", due: "none" },
    expected: [
      "OWN-1",
      "OWN-6",
      "OWN-7",
      "OWN-8",
      "OWN-9",
      "OWN-10",
      "OWN-11",
      "OWN-12",
      "OWN-13",
      "OWN-14",
      "OWN-15",
      "ALT-101",
      "ALT-102",
    ],
  },
  {
    name: "completed since",
    query: { order: "manual", completedSince: since(0) },
    expected: ["OWN-13"],
  },
  {
    name: "activity since",
    query: { order: "manual", activitySince: since(13) },
    expected: ["OWN-13", "OWN-14", "OWN-15", "ALT-101", "ALT-102"],
  },
  {
    name: "updated since",
    query: { order: "manual", updatedSince: since(14) },
    expected: ["OWN-14", "OWN-15", "ALT-101", "ALT-102"],
  },
  {
    name: "children by identifier",
    query: { order: "manual", parent: "OWN-1" },
    expected: ["OWN-2"],
  },
  {
    name: "children by uppercase id",
    query: { order: "manual", parent: ownId(1).toUpperCase() },
    expected: ["OWN-2"],
  },
  {
    name: "children of an archived parent",
    query: { order: "manual", parent: "OWN-5" },
    expected: ["OWN-6"],
  },
  {
    name: "only children across parents, including an archived parent",
    query: { order: "manual", hasParent: true },
    expected: ["OWN-2", "OWN-6", "OWN-11", "OWN-12"],
  },
  {
    name: "top-level issues",
    query: { order: "manual", parent: "none" },
    expected: [
      "OWN-1",
      "OWN-3",
      "OWN-4",
      "OWN-7",
      "OWN-8",
      "OWN-9",
      "OWN-10",
      "OWN-13",
      "OWN-14",
      "OWN-15",
      "ALT-101",
      "ALT-102",
    ],
  },
  {
    name: "parent from a foreign organisation",
    query: { order: "manual", parent: "FOR-1" },
    expected: failed(404, "Issue not found."),
  },
  {
    name: "new parent candidates exclude cycles and archived ancestors",
    query: { order: "manual", parentFor: "new" },
    expected: [
      "OWN-1",
      "OWN-2",
      "OWN-3",
      "OWN-4",
      "OWN-7",
      "OWN-8",
      "OWN-9",
      "OWN-10",
      "OWN-13",
      "OWN-14",
      "OWN-15",
      "ALT-101",
      "ALT-102",
    ],
  },
  {
    name: "parent candidates exclude a moving issue and its descendants",
    query: { order: "manual", parentFor: "OWN-1" },
    expected: [
      "OWN-3",
      "OWN-4",
      "OWN-7",
      "OWN-8",
      "OWN-9",
      "OWN-10",
      "OWN-13",
      "OWN-14",
      "OWN-15",
      "ALT-101",
      "ALT-102",
    ],
  },
  {
    name: "parent candidates exclude a tracker that is moving",
    query: { order: "manual", parentFor: "OWN-4" },
    expected: [
      "OWN-1",
      "OWN-2",
      "OWN-3",
      "OWN-7",
      "OWN-8",
      "OWN-9",
      "OWN-10",
      "OWN-13",
      "OWN-14",
      "OWN-15",
      "ALT-101",
      "ALT-102",
    ],
  },
  {
    name: "moving issue from a foreign organisation",
    query: { order: "manual", parentFor: "FOR-1" },
    expected: failed(404, "Issue not found."),
  },
];

const groupCases: { name: string; query: typeof GroupQuery.Type; expected: unknown }[] = [
  {
    name: "group candidates refuse a foreign child",
    query: { groupBy: "stateType", parentFor: "FOR-1" },
    expected: failed(404, "Issue not found."),
  },
  {
    name: "state type groups with one row each",
    query: { groupBy: "stateType", order: "manual", limitPerGroup: 1 },
    expected: [
      ["triage", 1, ["OWN-10"], false],
      ["backlog", 5, ["OWN-1"], true],
      ["unstarted", 4, ["OWN-2"], true],
      ["started", 3, ["OWN-3"], true],
      ["completed", 1, [], false],
      ["canceled", 1, [], false],
      ["duplicate", 1, [], false],
    ],
  },
  {
    name: "state type groups without rows",
    query: { groupBy: "stateType", order: "manual", limitPerGroup: 0 },
    expected: [
      ["triage", 1, [], false],
      ["backlog", 5, [], false],
      ["unstarted", 4, [], false],
      ["started", 3, [], false],
      ["completed", 1, [], false],
      ["canceled", 1, [], false],
      ["duplicate", 1, [], false],
    ],
  },
  {
    name: "state groups in project order",
    query: { groupBy: "state", project: "own", order: "manual" },
    expected: [
      ["Triage", 1, ["OWN-10"], false],
      ["Backlog", 4, ["OWN-1", "OWN-7", "OWN-11", "OWN-12"], false],
      ["Todo", 4, ["OWN-2", "OWN-6", "OWN-14", "OWN-15"], false],
      ["Blocked", 0, [], false],
      ["In Progress", 1, ["OWN-3"], false],
      ["Prüfung", 1, ["OWN-4"], false],
      ["Done", 1, [], false],
      ["Canceled", 1, [], false],
      ["Duplicate", 1, [], false],
    ],
  },
  {
    name: "state groups need a project",
    query: { groupBy: "state", order: "manual" },
    expected: failed(400, "State groups require a project."),
  },
  {
    name: "state groups keep search counts",
    query: { groupBy: "state", project: "own", q: "login", order: "manual" },
    expected: [
      ["Triage", 0, [], false],
      ["Backlog", 1, ["OWN-1"], false],
      ["Todo", 0, [], false],
      ["Blocked", 0, [], false],
      ["In Progress", 0, [], false],
      ["Prüfung", 0, [], false],
      ["Done", 0, [], false],
      ["Canceled", 0, [], false],
      ["Duplicate", 1, [], false],
    ],
  },
  {
    name: "group counts and rows match a lower-case accented query",
    query: { groupBy: "stateType", q: "ångström", order: "manual" },
    expected: [
      ["triage", 0, [], false],
      ["backlog", 0, [], false],
      ["unstarted", 1, ["OWN-2"], false],
      ["started", 0, [], false],
      ["completed", 0, [], false],
      ["canceled", 0, [], false],
      ["duplicate", 0, [], false],
    ],
  },
  {
    name: "state groups in a second project",
    query: { groupBy: "state", project: "alt", order: "manual" },
    expected: [
      ["Backlog", 1, ["ALT-102"], false],
      ["In Progress", 1, ["ALT-101"], false],
    ],
  },
  {
    name: "state type groups for a foreign project key",
    query: { groupBy: "stateType", project: "FOR" },
    expected: failed(404, "Project not found."),
  },
  {
    name: "group parent from a foreign organisation",
    query: { groupBy: "stateType", parent: "FOR-1" },
    expected: failed(404, "Issue not found."),
  },
];

const expected: Record<string, unknown> = {
  ...Object.fromEntries(listCases.map(({ name, expected }) => [name, expected])),
  ...Object.fromEntries(groupCases.map(({ name, expected }) => [name, expected])),
  "first manual page": ["OWN-1", "OWN-2", "OWN-3"],
  "group continuation": ["OWN-7", "OWN-11", "OWN-12", "ALT-102"],
  "cursor from another order": failed(400, "The cursor is invalid for these filters."),
};

function exercise(engine: Engine, names: ReadonlyMap<string, string>) {
  return Effect.gen(function* () {
    const progress = yield* engine.progress(["ALT", "OWN", "FOR", "MISSING"]);
    expect(progress.items.map((row) => row.key)).toEqual(["ALT", "OWN"]);
    for (const row of progress.items) {
      const { groups } = yield* engine.group({
        groupBy: "stateType",
        project: row.key,
        limitPerGroup: 0,
      });
      const counts = groups.filter((group) => !["duplicate", "canceled"].includes(group.stateType));
      expect(row.total).toBe(counts.reduce((sum, group) => sum + group.count, 0));
      expect(row.done).toBe(counts.find((group) => group.stateType === "completed")?.count ?? 0);
    }
    const results: Record<string, unknown> = {};
    const cursors: Record<string, string | null> = {};
    for (const { name, query, expected } of listCases) {
      results[name] = yield* outcome(engine.list(query), identifiers);
      if (!query.parentFor) {
        const count = yield* outcome(engine.count(query), (value) => value);
        expect(count).toEqual(Array.isArray(expected) ? expected.length : expected);
      }
    }
    for (const { name, query } of groupCases)
      results[name] = yield* outcome(engine.group(query), groupViews(names));

    for (const order of orders) {
      const everything = identifiers(yield* engine.list({ order, limit: 100 }));
      expect(everything).toHaveLength(16);
      const paged: string[] = [];
      let cursor: string | undefined;
      do {
        const page = yield* engine.list({ order, limit: 3, cursor });
        paged.push(...identifiers(page));
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
      expect(paged).toEqual(everything);
    }

    const tied = yield* engine.list({ order: "manual", limit: 14 });
    expect(identifiers(tied).at(-1)).toBe("OWN-15");
    expect(
      identifiers(yield* engine.list({ order: "manual", cursor: tied.nextCursor!, limit: 1 })),
    ).toEqual(["ALT-101"]);

    const first = yield* engine.list({ order: "manual", limit: 3 });
    results["first manual page"] = identifiers(first);
    cursors.firstManual = first.nextCursor;
    results["cursor from another order"] = yield* outcome(
      engine.list({ order: "priority", cursor: first.nextCursor ?? undefined }),
      identifiers,
    );

    const groups = yield* engine.group({ groupBy: "stateType", order: "manual", limitPerGroup: 1 });
    const backlog = groups.groups.find(({ stateType }) => stateType === "backlog")!;
    cursors.backlog = backlog.nextCursor;
    const continued: string[] = [];
    let cursor = backlog.nextCursor ?? undefined;
    while (cursor !== undefined) {
      const page = yield* engine.list({
        stateType: ["backlog"],
        order: "manual",
        limit: 1,
        cursor,
      });
      continued.push(...identifiers(page));
      cursor = page.nextCursor ?? undefined;
    }
    results["group continuation"] = continued;

    return { results, cursors };
  });
}

const namesOf = (data: Fixture) => new Map(data.states.map((state) => [state.id, state.name]));

const cycleFilters = [
  ["none", undefined],
  ["unplanned", undefined],
  ["none", "own"],
  ["unplanned", "own"],
  [ids.cycles.c3, "own"],
  ["3", "own"],
] as const;

/** How SQLite reads the issues of each filter. */
function scanCycles(db: SqliteDatabase, member: Member) {
  return Effect.forEach(cycleFilters, ([cycle, project]) =>
    Effect.gen(function* () {
      const { where } = yield* issueConditionsSqlite(db, member, null, {
        cycle: [cycle],
        project,
      });
      const plan = yield* db.all<{ detail: string }>(
        sql`explain query plan ${boundedIssueCount(sqlite, ids.org, where)}`,
      );
      const access = plan.find(({ detail }) => /\b(?:SCAN|SEARCH) issues\b/u.test(detail))?.detail;
      return { cycle, project, access };
    }),
  );
}

function runSqlite() {
  return withSqlite((db) =>
    Effect.gen(function* () {
      const data = fixture();
      yield* insertSqlite(db, data);
      const [member] = yield* db.select().from(sqlite.users).where(eq(sqlite.users.id, ids.ada));
      const run = yield* exercise(sqliteEngine(db, member!), namesOf(data));
      return { run, cycleScans: yield* scanCycles(db, member!) };
    }),
  );
}

// Each PostgreSQL test creates and migrates a database, which a busy machine does slowly.
setDefaultTimeout(60_000);

let sqliteRun: ReturnType<typeof runSqlite> | undefined;

test("SQLite issue lists and groups match the fixed fixture", async () => {
  sqliteRun = runSqlite();
  expect((await sqliteRun).run.results).toEqual(expected);
});

test("SQLite uses the cycle index for unplanned issues, cycle IDs and cycle numbers", async () => {
  const { cycleScans } = await (sqliteRun ??= runSqlite());
  expect<unknown>(cycleScans).toEqual(
    cycleFilters.map(([cycle, project]) => ({
      cycle,
      project,
      access: expect.stringContaining(
        "issues_organisation_cycle_idx (organisation_id=? AND cycle_id=?)",
      ),
    })),
  );
});

describe.skipIf(!testDatabase)("PostgreSQL issue lists", () => {
  test("match the same expectations and SQLite cursors on the same fixture", async () => {
    const database = await isolatedDatabase("issue_list");
    try {
      const postgresRun = await Effect.runPromise(
        Effect.gen(function* () {
          const data = fixture();
          const owner = yield* insertPostgres(data);
          const db = yield* Database;
          return yield* exercise(postgresEngine(db, owner), namesOf(data));
        }).pipe(Effect.provide(databaseLayer(database.url))),
      );
      expect(postgresRun.results).toEqual(expected);
      expect(postgresRun).toEqual((await (sqliteRun ?? runSqlite())).run);
    } finally {
      await database.drop();
    }
  });

  test("find the issues of a few cycles through the cycle index", async () => {
    const database = await isolatedDatabase("issue_cycle_plan");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const owner = yield* insertPostgres(fixture());
          const db = yield* Database;
          // Most issues are in one cycle, which is not asked for.
          yield* db.execute(sql`insert into issues (organisation_id, project_id, state_id, cycle_id,
              created_by_id, identifier, number, title, summary)
            select organisation_id, project_id, state_id, cycle_id, created_by_id,
              'FILL-' || n, 100000 + n, title, summary
            from issues, generate_series(1, 3000) as n where cycle_id = ${ids.cycles.c5}`);
          yield* db.execute(sql`analyze issues`);
          const { where } = yield* issueConditions(db, owner, null, {
            cycle: ["current", ids.cycles.c1],
          });
          const plan = JSON.stringify(
            yield* db.execute(sql`explain ${boundedIssueCount(postgres, ids.org, where)}`),
          );
          expect(plan).toMatch(/issues_organisation_cycle_idx.*Index Cond: .*AND \(cycle_id = ANY/);
        }).pipe(Effect.provide(databaseLayer(database.url))),
      );
    } finally {
      await database.drop();
    }
  });
});
