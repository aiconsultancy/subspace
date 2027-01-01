import { agentNameValues } from "../src/db/sqlite-agent-name";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { Client, type Notification } from "pg";
import { Database, databaseLayer } from "../src/db";
import type { SelectedDatabase } from "../src/db/selected";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import type { NewIssue } from "../src/issue-contract";
import { createIssue } from "../src/issues";
import * as postgres from "../src/schema";
import { foreignFleetDetail } from "../src/stores/fleet-ownership/policy";
import { frontendDesignApprovalRequired } from "../src/stores/human-approvals/policy";
import {
  type IssueActivityPublisher,
  sqliteIssueActivity,
} from "../src/stores/issue-activity/sqlite";
import { createIssueSqlite, issueCreateSqlite } from "../src/stores/issue-create/sqlite";
import { issueCreatePostgres } from "../src/stores/issue-create/postgres";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isIssueChange } from "./issue-channel";
import { isolatedSqliteDatabase } from "./local-sqlite";

// One set of creation scenarios, run against a migrated SQLite file and a migrated PostgreSQL
// database with the same fixture. Both engines must refuse, number, link and publish alike.

type Payload = typeof NewIssue.Type;
type Who =
  | "admin"
  | "member"
  | "captain"
  | "crew"
  | "assignee"
  | "mentioned"
  | "inactive"
  | "foreign";
type Project = "main" | "alpha" | "beta" | "archived" | "frontend" | "nodup" | "foreign";
type Step = "todo" | "started" | "done" | "duplicate";
type Named = "parent" | "retired" | "tracker" | "related" | "foreign";

type Fixture = {
  readonly org: string;
  readonly otherOrg: string;
  readonly people: Record<Who, string>;
  readonly fleets: { readonly alpha: string; readonly beta: string };
  readonly initiatives: { readonly alpha: string; readonly beta: string; readonly loose: string };
  readonly projects: Record<Project, string>;
  readonly states: Record<Project, Record<Step, string>>;
  readonly labels: {
    readonly backend: string;
    readonly retired: string;
    readonly frontend: string;
    readonly foreign: string;
  };
  readonly milestones: { readonly main: string; readonly alpha: string };
  readonly cycles: { readonly current: string; readonly closed: string };
  readonly issues: Record<Named, { readonly id: string; readonly identifier: string }>;
};

/** A creation as a caller sees it: the fields the scenarios assert on. */
type Summary = {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly summary: string | null;
  readonly description: string | null;
  readonly state: string;
  readonly stateId: string;
  readonly readyForAgents: boolean;
  readonly version: number;
  readonly assigneeId: string | null;
  readonly parent: string | null;
  readonly duplicateOf: string | null;
  readonly labelIds: readonly string[];
  readonly mentions: readonly string[];
  readonly relayedCrew: { readonly name: string; readonly model: string } | null;
  readonly estimate: number | null;
  readonly priority: number;
  readonly milestoneId: string | null;
  readonly cycleId: string | null;
  readonly createdById: string | null;
};

type Detail = {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly summary: string | null;
  readonly description: string | null;
  readonly state: { readonly id: string; readonly type: string };
  readonly readyForAgents: boolean;
  readonly version: number;
  readonly assignee: { readonly userId: string } | null;
  readonly parent: { readonly identifier: string } | null;
  readonly duplicateOf: { readonly identifier: string } | null;
  readonly labels: readonly { readonly id: string }[];
  readonly mentions: readonly { readonly userId: string }[];
  readonly relayedCrew: { readonly name: string; readonly model: string } | null;
  readonly estimate: number | null;
  readonly priority: number;
  readonly milestoneId: string | null;
  readonly cycleId: string | null;
  readonly createdBy: { readonly userId: string } | null;
};

type Counts = {
  readonly issues: number;
  readonly activity: number;
  readonly audits: number;
  readonly notifications: number;
  readonly labels: number;
  readonly relations: number;
};

type Harness = {
  readonly fx: Fixture;
  readonly blockedParent: (parentId: string, movingId?: string) => Effect.Effect<boolean, unknown>;
  readonly create: (who: Who, payload: Payload, key?: string) => Effect.Effect<Summary, unknown>;
  /** Two creations under one key, started together. */
  readonly race: (
    who: Who,
    payload: Payload,
    key: string,
  ) => Effect.Effect<readonly Summary[], unknown>;
  readonly counter: (project: Project) => Effect.Effect<number, unknown>;
  readonly counts: () => Effect.Effect<Counts, unknown>;
  readonly edges: () => Effect.Effect<readonly string[], unknown>;
  readonly notices: () => Effect.Effect<readonly string[], unknown>;
  /** The live events published so far, as "identifier action". */
  readonly events: () => Effect.Effect<readonly string[], unknown>;
};

type Body = (h: Harness) => Effect.Effect<void, unknown>;
type Engine = {
  readonly name: string;
  readonly skip: boolean;
  readonly run: (body: Body) => Promise<void>;
};

const id = () => crypto.randomUUID();
const projects: readonly Project[] = [
  "main",
  "alpha",
  "beta",
  "archived",
  "frontend",
  "nodup",
  "foreign",
];
const steps: readonly Step[] = ["todo", "started", "done", "duplicate"];

function plan(): Fixture {
  const states = Object.fromEntries(
    projects.map((project) => [project, Object.fromEntries(steps.map((step) => [step, id()]))]),
  ) as Fixture["states"];
  return {
    org: id(),
    otherOrg: id(),
    people: {
      admin: id(),
      member: id(),
      captain: id(),
      crew: id(),
      assignee: id(),
      mentioned: id(),
      inactive: id(),
      foreign: id(),
    },
    fleets: { alpha: id(), beta: id() },
    initiatives: { alpha: id(), beta: id(), loose: id() },
    projects: Object.fromEntries(projects.map((project) => [project, id()])) as Fixture["projects"],
    states,
    labels: { backend: id(), retired: id(), frontend: id(), foreign: id() },
    milestones: { main: id(), alpha: id() },
    cycles: { current: id(), closed: id() },
    issues: {
      parent: { id: id(), identifier: "MAIN-1" },
      retired: { id: id(), identifier: "MAIN-2" },
      tracker: { id: id(), identifier: "MAIN-3" },
      related: { id: id(), identifier: "MAIN-4" },
      foreign: { id: id(), identifier: "FOR-1" },
    },
  };
}

/** The fixture rows, shaped for both schemas. Each engine adds its own text keys where it needs them. */
function rows(fx: Fixture) {
  const archivedAt = new Date("2026-11-01T00:00:00.000Z");
  const project = (name: Project, key: string, organisationId: string, leadId: string) => ({
    id: fx.projects[name],
    organisationId,
    key,
    name: key,
    leadId,
    createdByUserId: leadId,
    defaultStateId: fx.states[name].todo,
  });
  const state = (name: Project, step: Step, organisationId: string, projectId: string) => ({
    id: fx.states[name][step],
    organisationId,
    projectId,
    name: step,
    type: { todo: "unstarted", started: "started", done: "completed", duplicate: "duplicate" }[
      step
    ] as "unstarted" | "started" | "completed" | "duplicate",
    position: { todo: 1, started: 2, done: 3, duplicate: 4 }[step],
    isDefault: step === "todo",
  });
  const issue = (
    named: Named,
    organisationId: string,
    projectId: string,
    number: number,
    stateId: string,
    createdById: string,
    type: "issue" | "tracker" = "issue",
  ) => ({
    id: fx.issues[named].id,
    organisationId,
    projectId,
    number,
    identifier: fx.issues[named].identifier,
    type,
    title: named,
    summary: `${named} summary`,
    stateId,
    createdById,
  });
  const user = (organisationId: string, userId: string, displayName: string) => ({
    id: userId,
    organisationId,
    subject: `${userId}@example.com`,
    displayName,
  });
  const agent = (userId: string, displayName: string, agentRank: "captain" | "crew") => ({
    ...user(fx.org, userId, displayName),
    ...agentNameValues({ name: displayName }),
    agentRank,
    agentFleet: "alpha",
    agentFleetId: fx.fleets.alpha,
    agentModel: "example-model",
    registeredById: fx.people.admin,
  });
  const label = (
    id: string,
    organisationId: string,
    name: string,
    state: "active" | "archived",
  ) => ({
    id,
    organisationId,
    name,
    color: "#2563eb",
    state,
  });
  return {
    organisations: [
      { id: fx.org, provider: "dev" as const, externalId: `issue-create-${fx.org}` },
      { id: fx.otherOrg, provider: "dev" as const, externalId: `issue-create-${fx.otherOrg}` },
    ],
    fleets: [
      { id: fx.fleets.alpha, organisationId: fx.org, slug: "alpha", name: "Alpha fleet" },
      { id: fx.fleets.beta, organisationId: fx.org, slug: "beta", name: "Beta fleet" },
    ],
    users: [
      { ...user(fx.org, fx.people.admin, "Ada Admin"), role: "admin" as const },
      user(fx.org, fx.people.member, "Mia Member"),
      agent(fx.people.captain, "Alpha captain", "captain"),
      agent(fx.people.crew, "Alpha crew", "crew"),
      user(fx.org, fx.people.assignee, "Bea Assignee"),
      user(fx.org, fx.people.mentioned, "Cleo Mentioned"),
      { ...user(fx.org, fx.people.inactive, "Ian Inactive"), active: false },
      user(fx.otherOrg, fx.people.foreign, "Sam Stranger"),
    ],
    initiatives: [
      {
        id: fx.initiatives.alpha,
        organisationId: fx.org,
        name: "Alpha",
        ownerId: fx.people.admin,
        fleetId: fx.fleets.alpha,
        parentId: null,
      },
      {
        id: fx.initiatives.beta,
        organisationId: fx.org,
        name: "Beta",
        ownerId: fx.people.admin,
        fleetId: fx.fleets.beta,
        parentId: null,
      },
      {
        id: fx.initiatives.loose,
        organisationId: fx.org,
        name: "Loose",
        ownerId: fx.people.admin,
        fleetId: null,
        parentId: null,
      },
    ],
    projects: [
      {
        ...project("main", "MAIN", fx.org, fx.people.admin),
        initiativeId: fx.initiatives.loose,
        estimateScale: "fibonacci" as const,
        nextIssueNumber: 10,
      },
      {
        ...project("alpha", "ALPHA", fx.org, fx.people.admin),
        initiativeId: fx.initiatives.alpha,
        estimateScale: "notUsed" as const,
        nextIssueNumber: 1,
      },
      {
        ...project("beta", "BETA", fx.org, fx.people.admin),
        initiativeId: fx.initiatives.beta,
        estimateScale: "notUsed" as const,
        nextIssueNumber: 1,
      },
      {
        ...project("archived", "ARC", fx.org, fx.people.admin),
        initiativeId: fx.initiatives.loose,
        estimateScale: "notUsed" as const,
        nextIssueNumber: 1,
        archivedAt,
      },
      {
        ...project("frontend", "FRONT", fx.org, fx.people.admin),
        initiativeId: fx.initiatives.loose,
        estimateScale: "notUsed" as const,
        nextIssueNumber: 1,
        requireFrontendDesignApproval: true,
      },
      {
        ...project("nodup", "NODUP", fx.org, fx.people.admin),
        initiativeId: fx.initiatives.loose,
        estimateScale: "notUsed" as const,
        nextIssueNumber: 1,
      },
      {
        ...project("foreign", "FOR", fx.otherOrg, fx.people.foreign),
        initiativeId: null,
        estimateScale: "notUsed" as const,
        nextIssueNumber: 2,
      },
    ],
    states: projects.flatMap((name) =>
      name === "foreign"
        ? [state(name, "todo", fx.otherOrg, fx.projects[name])]
        : name === "nodup"
          ? [state(name, "todo", fx.org, fx.projects[name])]
          : steps.map((step) => state(name, step, fx.org, fx.projects[name])),
    ),
    labels: [
      label(fx.labels.backend, fx.org, "Backend", "active"),
      label(fx.labels.retired, fx.org, "Retired", "archived"),
      label(fx.labels.frontend, fx.org, "frontend", "active"),
      label(fx.labels.foreign, fx.otherOrg, "Foreign", "active"),
    ],
    milestones: [
      {
        id: fx.milestones.main,
        organisationId: fx.org,
        projectId: fx.projects.main,
        name: "Main milestone",
        sortOrder: 0,
      },
      {
        id: fx.milestones.alpha,
        organisationId: fx.org,
        projectId: fx.projects.alpha,
        name: "Alpha milestone",
        sortOrder: 0,
      },
    ],
    cycles: [
      {
        id: fx.cycles.current,
        organisationId: fx.org,
        projectId: fx.projects.main,
        number: 1,
        state: "current" as const,
        startDate: "2026-12-01",
        endDate: "2026-12-14",
      },
      {
        id: fx.cycles.closed,
        organisationId: fx.org,
        projectId: fx.projects.main,
        number: 2,
        state: "closed" as const,
        startDate: "2026-11-01",
        endDate: "2026-11-14",
      },
    ],
    issues: [
      issue("parent", fx.org, fx.projects.main, 1, fx.states.main.todo, fx.people.admin),
      {
        ...issue("retired", fx.org, fx.projects.main, 2, fx.states.main.todo, fx.people.admin),
        archivedAt,
        archivedById: fx.people.admin,
      },
      issue(
        "tracker",
        fx.org,
        fx.projects.main,
        3,
        fx.states.main.todo,
        fx.people.admin,
        "tracker",
      ),
      issue("related", fx.org, fx.projects.main, 4, fx.states.main.todo, fx.people.admin),
      issue(
        "foreign",
        fx.otherOrg,
        fx.projects.foreign,
        1,
        fx.states.foreign.todo,
        fx.people.foreign,
      ),
    ],
  };
}

const eventOf = (payload: string) => {
  const change = JSON.parse(payload) as { identifier: string; action: string };
  return `${change.identifier} ${change.action}`;
};

const summarise = (d: Detail): Summary => ({
  id: d.id,
  identifier: d.identifier,
  title: d.title,
  summary: d.summary,
  description: d.description,
  state: d.state.type,
  stateId: d.state.id,
  readyForAgents: d.readyForAgents,
  version: d.version,
  assigneeId: d.assignee?.userId ?? null,
  parent: d.parent?.identifier ?? null,
  duplicateOf: d.duplicateOf?.identifier ?? null,
  labelIds: d.labels.map(({ id }) => id),
  mentions: d.mentions.map(({ userId }) => userId),
  relayedCrew: d.relayedCrew,
  estimate: d.estimate,
  priority: d.priority,
  milestoneId: d.milestoneId,
  cycleId: d.cycleId,
  createdById: d.createdBy?.userId ?? null,
});

const payload = (projectId: string, overrides: Partial<Payload> = {}): Payload => ({
  projectId,
  title: "Created",
  summary: "Created summary",
  ...overrides,
});

function seedSqlite(db: SqliteDatabase, fx: Fixture) {
  const data = rows(fx);
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values(data.organisations);
    yield* db.insert(sqlite.fleets).values(data.fleets);
    yield* db.insert(sqlite.users).values(data.users);
    yield* db.insert(sqlite.initiatives).values(data.initiatives);
    yield* db.insert(sqlite.projects).values(data.projects);
    yield* db
      .insert(sqlite.states)
      .values(
        data.states.map((row) => ({ ...row, ...workflowStateNameValues({ name: row.name }) })),
      );
    yield* db.insert(sqlite.labels).values(data.labels);
    yield* db.insert(sqlite.milestones).values(data.milestones);
    yield* db.insert(sqlite.cycles).values(data.cycles);
    yield* db.insert(sqlite.issues).values(
      data.issues.map((row) => ({
        ...row,
        ...issueTextValues({ title: row.title, summary: row.summary }),
      })),
    );
  });
}

function seedPostgres(fx: Fixture) {
  const data = rows(fx);
  return Effect.gen(function* () {
    const db = yield* Database;
    yield* db.insert(postgres.organisations).values(data.organisations);
    yield* db.insert(postgres.fleets).values(data.fleets);
    yield* db.insert(postgres.users).values(data.users);
    yield* db.insert(postgres.initiatives).values(data.initiatives);
    yield* db.insert(postgres.projects).values(data.projects);
    yield* db.insert(postgres.states).values(data.states);
    yield* db.insert(postgres.labels).values(data.labels);
    yield* db.insert(postgres.milestones).values(data.milestones);
    yield* db.insert(postgres.cycles).values(data.cycles);
    yield* db.insert(postgres.issues).values(data.issues);
  });
}

function sqliteHarness(
  fx: Fixture,
  db: SqliteDatabase,
  other: SqliteDatabase,
  events: string[],
): Harness {
  const publish: IssueActivityPublisher = (payload) =>
    Effect.sync(() => {
      if (isIssueChange(payload)) events.push(eventOf(payload));
    });
  const memberOf = (who: Who) =>
    db
      .select()
      .from(sqlite.users)
      .where(eq(sqlite.users.id, fx.people[who]))
      .pipe(Effect.map(([row]) => row as Member));
  const createOn = (conn: SqliteDatabase, who: Who, body: Payload, key?: string) =>
    Effect.flatMap(memberOf(who), (member) =>
      createIssueSqlite(sqliteIssueActivity(conn, publish), member, body, key),
    ).pipe(Effect.map(summarise));
  const rowCount = (rows: readonly unknown[]) => rows.length;
  const countRows = (
    table: "issues" | "activity" | "audits" | "notifications" | "labels" | "relations",
  ): Effect.Effect<number, unknown> => {
    switch (table) {
      case "issues":
        return db
          .select()
          .from(sqlite.issues)
          .where(eq(sqlite.issues.organisationId, fx.org))
          .pipe(Effect.map(rowCount));
      case "activity":
        return db
          .select()
          .from(sqlite.issueActivity)
          .where(eq(sqlite.issueActivity.organisationId, fx.org))
          .pipe(Effect.map(rowCount));
      case "audits":
        return db
          .select()
          .from(sqlite.auditLogs)
          .where(eq(sqlite.auditLogs.organisationId, fx.org))
          .pipe(Effect.map(rowCount));
      case "notifications":
        return db
          .select()
          .from(sqlite.issueNotifications)
          .where(eq(sqlite.issueNotifications.organisationId, fx.org))
          .pipe(Effect.map(rowCount));
      case "labels":
        return db
          .select()
          .from(sqlite.issueLabels)
          .where(eq(sqlite.issueLabels.organisationId, fx.org))
          .pipe(Effect.map(rowCount));
      case "relations":
        return db
          .select()
          .from(sqlite.issueRelations)
          .where(eq(sqlite.issueRelations.organisationId, fx.org))
          .pipe(Effect.map(rowCount));
    }
  };
  return {
    fx,
    blockedParent: (parentId, movingId) =>
      sqliteIssueActivity(db, publish).withIssueActivity((tx, append) =>
        Effect.flatMap(memberOf("admin"), (member) =>
          issueCreateSqlite(tx, member, append, publish).blockedParent(parentId, movingId),
        ),
      ),
    create: (who, body, key) => createOn(db, who, body, key),
    race: (who, body, key) =>
      Effect.all([createOn(db, who, body, key), createOn(other, who, body, key)], {
        concurrency: "unbounded",
      }),
    counter: (project) =>
      db
        .select({ next: sqlite.projects.nextIssueNumber })
        .from(sqlite.projects)
        .where(eq(sqlite.projects.id, fx.projects[project]))
        .pipe(Effect.map(([row]) => row?.next ?? -1)),
    counts: () =>
      Effect.all({
        issues: countRows("issues"),
        activity: countRows("activity"),
        audits: countRows("audits"),
        notifications: countRows("notifications"),
        labels: countRows("labels"),
        relations: countRows("relations"),
      }),
    edges: () =>
      Effect.gen(function* () {
        const ids = new Map(
          (yield* db
            .select()
            .from(sqlite.issues)
            .where(eq(sqlite.issues.organisationId, fx.org))).map(
            (row) => [row.id, row.identifier] as const,
          ),
        );
        const edges = yield* db
          .select()
          .from(sqlite.issueRelations)
          .where(eq(sqlite.issueRelations.organisationId, fx.org));
        return edges
          .map(
            ({ kind, sourceId, targetId }) => `${kind} ${ids.get(sourceId)}>${ids.get(targetId)}`,
          )
          .sort();
      }),
    notices: () =>
      db
        .select()
        .from(sqlite.issueNotifications)
        .where(eq(sqlite.issueNotifications.organisationId, fx.org))
        .pipe(Effect.map((rows) => rows.map(({ userId, type }) => `${userId}:${type}`).sort())),
    events: () => Effect.sync(() => [...events]),
  };
}

function postgresHarness(fx: Fixture, url: string, readEvents: Harness["events"]): Harness {
  const provided = <A, E>(effect: Effect.Effect<A, E, Database | SelectedDatabase>) =>
    Effect.scoped(effect.pipe(Effect.provide(databaseLayer(url))));
  const onDb = <A, E>(read: (db: (typeof Database)["Service"]) => Effect.Effect<A, E>) =>
    provided(Effect.flatMap(Database, read));
  const memberOf = (db: (typeof Database)["Service"], who: Who) =>
    db
      .select()
      .from(postgres.users)
      .where(eq(postgres.users.id, fx.people[who]))
      .pipe(Effect.map(([row]) => row as Member));
  const createOn = (who: Who, body: Payload, key?: string) =>
    provided(
      Effect.flatMap(Database, (db) =>
        Effect.flatMap(memberOf(db, who), (member) => createIssue(member, body, key)),
      ),
    ).pipe(Effect.map(summarise));
  const rowCount = (rows: readonly unknown[]) => rows.length;
  const countRows = (
    table: "issues" | "activity" | "audits" | "notifications" | "labels" | "relations",
  ): Effect.Effect<number, unknown> =>
    onDb((db) => {
      switch (table) {
        case "issues":
          return db
            .select()
            .from(postgres.issues)
            .where(eq(postgres.issues.organisationId, fx.org))
            .pipe(Effect.map(rowCount));
        case "activity":
          return db
            .select()
            .from(postgres.issueActivity)
            .where(eq(postgres.issueActivity.organisationId, fx.org))
            .pipe(Effect.map(rowCount));
        case "audits":
          return db
            .select()
            .from(postgres.auditLogs)
            .where(eq(postgres.auditLogs.organisationId, fx.org))
            .pipe(Effect.map(rowCount));
        case "notifications":
          return db
            .select()
            .from(postgres.issueNotifications)
            .where(eq(postgres.issueNotifications.organisationId, fx.org))
            .pipe(Effect.map(rowCount));
        case "labels":
          return db
            .select()
            .from(postgres.issueLabels)
            .where(eq(postgres.issueLabels.organisationId, fx.org))
            .pipe(Effect.map(rowCount));
        case "relations":
          return db
            .select()
            .from(postgres.issueRelations)
            .where(eq(postgres.issueRelations.organisationId, fx.org))
            .pipe(Effect.map(rowCount));
      }
    });
  return {
    fx,
    blockedParent: (parentId, movingId) =>
      onDb((db) =>
        Effect.flatMap(memberOf(db, "admin"), (member) =>
          issueCreatePostgres(db, member).blockedParent(parentId, movingId),
        ),
      ),
    create: (who, body, key) => createOn(who, body, key),
    race: (who, body, key) =>
      Effect.all([createOn(who, body, key), createOn(who, body, key)], {
        concurrency: "unbounded",
      }),
    counter: (project) =>
      onDb((db) =>
        db
          .select({ next: postgres.projects.nextIssueNumber })
          .from(postgres.projects)
          .where(eq(postgres.projects.id, fx.projects[project]))
          .pipe(Effect.map(([row]) => row?.next ?? -1)),
      ),
    counts: () =>
      Effect.all({
        issues: countRows("issues"),
        activity: countRows("activity"),
        audits: countRows("audits"),
        notifications: countRows("notifications"),
        labels: countRows("labels"),
        relations: countRows("relations"),
      }),
    edges: () =>
      onDb((db) =>
        Effect.gen(function* () {
          const ids = new Map(
            (yield* db
              .select()
              .from(postgres.issues)
              .where(eq(postgres.issues.organisationId, fx.org))).map(
              (row) => [row.id, row.identifier] as const,
            ),
          );
          const edges = yield* db
            .select()
            .from(postgres.issueRelations)
            .where(eq(postgres.issueRelations.organisationId, fx.org));
          return edges
            .map(
              ({ kind, sourceId, targetId }) => `${kind} ${ids.get(sourceId)}>${ids.get(targetId)}`,
            )
            .sort();
        }),
      ),
    notices: () =>
      onDb((db) =>
        db
          .select()
          .from(postgres.issueNotifications)
          .where(eq(postgres.issueNotifications.organisationId, fx.org))
          .pipe(Effect.map((rows) => rows.map(({ userId, type }) => `${userId}:${type}`).sort())),
      ),
    events: readEvents,
  };
}

async function withSqlite(body: Body) {
  const file = await isolatedSqliteDatabase();
  const events: string[] = [];
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* openSqlite(file.path);
          const other = yield* openSqlite(file.path);
          const fx = plan();
          yield* seedSqlite(db, fx);
          return yield* body(sqliteHarness(fx, db, other, events));
        }),
      ),
    );
  } finally {
    await file.drop();
  }
}

async function withPostgres(body: Body) {
  const fixture = await isolatedDatabase("issue_create");
  const events: string[] = [];
  const listener = new Client({ connectionString: fixture.url });
  await listener.connect();
  await listener.query("LISTEN subspace_issues; LISTEN subspace_issue_test_barrier");
  listener.on("notification", (message) => {
    if (message.channel === "subspace_issues" && message.payload && isIssueChange(message.payload))
      events.push(eventOf(message.payload));
  });
  const readEvents = () =>
    Effect.promise(async () => {
      const token = crypto.randomUUID();
      const delivered = Promise.withResolvers<void>();
      const onBarrier = (message: Notification) => {
        if (message.channel === "subspace_issue_test_barrier" && message.payload === token)
          delivered.resolve();
      };
      listener.on("notification", onBarrier);
      try {
        // PostgreSQL delivers notifications in commit order. The marker follows the writes.
        await listener.query("select pg_notify('subspace_issue_test_barrier', $1)", [token]);
        await delivered.promise;
        return [...events];
      } finally {
        listener.off("notification", onBarrier);
      }
    }).pipe(Effect.timeout("2 seconds"));
  try {
    const fx = plan();
    await Effect.runPromise(
      Effect.scoped(seedPostgres(fx).pipe(Effect.provide(databaseLayer(fixture.url)))),
    );
    await Effect.runPromise(body(postgresHarness(fx, fixture.url, readEvents)));
  } finally {
    await listener.end();
    await fixture.drop();
  }
}

const engines: readonly Engine[] = [
  { name: "SQLite", skip: false, run: withSqlite },
  { name: "PostgreSQL", skip: !testDatabase, run: withPostgres },
];

const refusal = (error: unknown, status: number, detail: string) =>
  expect(error).toMatchObject({ status, detail });

/** Every count the refusals must leave as they were: records, numbers and published events. */
function untouched(h: Harness) {
  return Effect.gen(function* () {
    return {
      counts: yield* h.counts(),
      counter: yield* h.counter("main"),
      edges: yield* h.edges(),
      notices: yield* h.notices(),
      events: yield* h.events(),
    };
  });
}

for (const engine of engines)
  describe.skipIf(engine.skip)(`issue creation on ${engine.name}`, () => {
    const scenario = (title: string, body: Body) => test(title, () => engine.run(body), 60000);

    scenario("scopes parent ancestry and rejects archived and self parents", (h) =>
      Effect.gen(function* () {
        const { parent, retired, foreign } = h.fx.issues;
        expect(yield* h.blockedParent(id())).toBe(false);
        expect(yield* h.blockedParent(foreign.id, foreign.id)).toBe(false);
        expect(yield* h.blockedParent(parent.id)).toBe(false);
        expect(yield* h.blockedParent(retired.id)).toBe(true);
        expect(yield* h.blockedParent(parent.id.toUpperCase(), parent.id.toUpperCase())).toBe(true);
      }),
    );

    scenario("imports as the human creator without notifying mentions or replaying writes", (h) =>
      Effect.gen(function* () {
        const { projects, people } = h.fx;
        const input = payload(projects.main, {
          description: `@[Cleo](member:${people.mentioned})`,
          isImport: true,
          provenance: { sourceSystem: "Archive", originalIdentifier: "OLD-1" },
        });
        const before = yield* untouched(h);
        expect(yield* Effect.flip(h.create("captain", input))).toMatchObject({ status: 403 });
        expect(yield* untouched(h)).toEqual(before);
        const first = yield* h.create("admin", input, "import-1");
        expect(first.createdById).toBe(people.admin);
        expect(yield* h.create("admin", input, "import-1")).toEqual(first);
        expect(yield* h.notices()).toEqual([]);
        expect(yield* h.events()).toEqual(["MAIN-10 issueCreated"]);
      }),
    );

    scenario(
      "numbers, links, labels, mentions and publishes one event for a new issue and one for its relation",
      (h) =>
        Effect.gen(function* () {
          const fx = h.fx;
          const before = yield* h.counts();
          const created = yield* h.create(
            "admin",
            payload(fx.projects.main, {
              description: `Review @[Cleo](member:${fx.people.mentioned})`,
              priority: 2,
              estimate: 3,
              labelIds: [fx.labels.backend],
              parentId: fx.issues.parent.identifier,
              relations: { blocks: [fx.issues.related.identifier] },
            }),
          );
          expect(created).toMatchObject({
            identifier: "MAIN-10",
            title: "Created",
            summary: "Created summary",
            description: `Review @[Cleo](member:${fx.people.mentioned})`,
            state: "unstarted",
            stateId: fx.states.main.todo,
            readyForAgents: false,
            version: 1,
            assigneeId: null,
            parent: "MAIN-1",
            duplicateOf: null,
            labelIds: [fx.labels.backend],
            mentions: [fx.people.mentioned],
            estimate: 3,
            priority: 2,
            createdById: fx.people.admin,
          });
          expect(yield* h.counter("main")).toBe(11);
          expect(yield* h.edges()).toEqual(["blocks MAIN-10>MAIN-4"]);
          expect(yield* h.notices()).toEqual([`${fx.people.mentioned}:mentioned`]);
          const after = yield* h.counts();
          expect(after.issues).toBe(before.issues + 1);
          expect(after.activity).toBe(before.activity + 1);
          expect(after.audits).toBe(before.audits + 1);
          expect(after.labels).toBe(before.labels + 1);
          expect(after.relations).toBe(before.relations + 1);
          expect(yield* h.events()).toEqual(["MAIN-10 issueCreated", "MAIN-4 issueUpdated"]);
        }),
    );

    scenario("replays an idempotency key without a number, a write or an event", (h) =>
      Effect.gen(function* () {
        const fx = h.fx;
        const first = yield* h.create(
          "admin",
          payload(fx.projects.main, { title: "Keyed" }),
          "key-1",
        );
        const before = yield* untouched(h);
        const replay = yield* h.create(
          "admin",
          payload(fx.projects.main, { title: "A different title" }),
          "key-1",
        );
        expect(replay).toEqual(first);
        expect(yield* untouched(h)).toEqual(before);
        // The key scopes to the creating member: another member's creation under it is new.
        const other = yield* h.create(
          "member",
          payload(fx.projects.main, { title: "Keyed" }),
          "key-1",
        );
        expect(other.identifier).toBe("MAIN-11");
        expect(other.createdById).toBe(fx.people.member);
        expect(yield* h.counter("main")).toBe(12);
        expect(yield* h.events()).toEqual(["MAIN-10 issueCreated", "MAIN-11 issueCreated"]);
        // Keys are verbatim: neither case folding nor trimming joins distinct requests.
        for (const key of ["KEY-1", " key-1 "]) {
          const distinct = yield* h.create("admin", payload(fx.projects.main), key);
          expect(distinct.id).not.toBe(first.id);
          const unchanged = yield* untouched(h);
          expect(yield* h.create("admin", payload(fx.projects.main), key)).toEqual(distinct);
          expect(yield* untouched(h)).toEqual(unchanged);
        }
        expect(yield* h.counter("main")).toBe(14);
      }),
    );

    scenario("creates one issue for two creations that race on one key", (h) =>
      Effect.gen(function* () {
        const fx = h.fx;
        const before = yield* h.counts();
        const results = yield* h.race(
          "admin",
          payload(fx.projects.main, { title: "Raced" }),
          "race-1",
        );
        expect(results).toHaveLength(2);
        expect(results[1]).toEqual(results[0]);
        expect(results[0]?.identifier).toBe("MAIN-10");
        expect(yield* h.counter("main")).toBe(11);
        const after = yield* h.counts();
        expect(after.issues).toBe(before.issues + 1);
        expect(after.audits).toBe(before.audits + 1);
        expect(yield* h.events()).toEqual(["MAIN-10 issueCreated"]);
      }),
    );

    scenario("rolls back the number, issue, records and event after a refused relation", (h) =>
      Effect.gen(function* () {
        const fx = h.fx;
        const before = yield* untouched(h);
        const relation = yield* Effect.flip(
          h.create(
            "admin",
            payload(fx.projects.main, { relations: { blocks: [fx.issues.retired.identifier] } }),
          ),
        );
        refusal(relation, 400, "Relate this issue to a different active issue.");
        const mention = yield* Effect.flip(
          h.create(
            "admin",
            payload(fx.projects.main, {
              description: `@[Ian](member:${fx.people.inactive})`,
            }),
          ),
        );
        refusal(mention, 400, "Mention existing active members of this organisation.");
        const label = yield* Effect.flip(
          h.create("admin", payload(fx.projects.main, { labelIds: [fx.labels.retired] })),
        );
        refusal(label, 400, "Labels must be active and belong to the organisation.");
        expect(yield* untouched(h)).toEqual(before);
        // The number the refused creations took is free again.
        const created = yield* h.create("admin", payload(fx.projects.main));
        expect(created.identifier).toBe("MAIN-10");
      }),
    );

    scenario("refuses another organisation's member and references and stores nothing", (h) =>
      Effect.gen(function* () {
        const fx = h.fx;
        const before = yield* untouched(h);
        refusal(
          yield* Effect.flip(h.create("foreign", payload(fx.projects.main))),
          404,
          "Project not found.",
        );
        refusal(
          yield* Effect.flip(
            h.create("admin", payload(fx.projects.main, { labelIds: [fx.labels.foreign] })),
          ),
          400,
          "Labels must be active and belong to the organisation.",
        );
        refusal(
          yield* Effect.flip(
            h.create(
              "admin",
              payload(fx.projects.main, { parentId: fx.issues.foreign.identifier }),
            ),
          ),
          404,
          "Issue not found.",
        );
        refusal(
          yield* Effect.flip(
            h.create(
              "admin",
              payload(fx.projects.main, { relations: { relatedTo: [fx.issues.foreign.id] } }),
            ),
          ),
          404,
          "Issue not found.",
        );
        refusal(
          yield* Effect.flip(
            h.create(
              "admin",
              payload(fx.projects.main, { assigneeId: fx.people.foreign, readyForAgents: false }),
            ),
          ),
          400,
          "Owners must be active humans and assignees must be active organisation members.",
        );
        refusal(
          yield* Effect.flip(
            h.create(
              "admin",
              payload(fx.projects.main, { description: `@[Sam](member:${fx.people.foreign})` }),
            ),
          ),
          400,
          "Mention existing active members of this organisation.",
        );
        expect(yield* untouched(h)).toEqual(before);
      }),
    );

    scenario("lets a fleet's agents dispatch only in their own fleet's projects", (h) =>
      Effect.gen(function* () {
        const fx = h.fx;
        const before = yield* untouched(h);
        refusal(
          yield* Effect.flip(
            h.create("captain", payload(fx.projects.beta, { assigneeId: fx.people.assignee })),
          ),
          403,
          foreignFleetDetail,
        );
        refusal(
          yield* Effect.flip(h.create("crew", payload(fx.projects.beta, { readyForAgents: true }))),
          403,
          foreignFleetDetail,
        );
        expect(yield* untouched(h)).toEqual(before);

        const owned = yield* h.create(
          "captain",
          payload(fx.projects.alpha, { assigneeId: fx.people.assignee }),
        );
        expect(owned.assigneeId).toBe(fx.people.assignee);
        // A creation that dispatches nothing needs no fleet, even in another fleet's project.
        const undispatched = yield* h.create("captain", payload(fx.projects.beta));
        expect(undispatched.assigneeId).toBeNull();
        const unfleeted = yield* h.create(
          "captain",
          payload(fx.projects.main, { assigneeId: fx.people.assignee }),
        );
        expect(unfleeted.assigneeId).toBe(fx.people.assignee);
      }),
    );

    scenario("keeps the ready-for-agents rules on creation", (h) =>
      Effect.gen(function* () {
        const fx = h.fx;
        refusal(
          yield* Effect.flip(
            h.create(
              "admin",
              payload(fx.projects.main, { readyForAgents: true, assigneeId: fx.people.assignee }),
            ),
          ),
          400,
          "Remove the assignee before marking the issue ready for agents.",
        );
        refusal(
          yield* Effect.flip(
            h.create("admin", payload(fx.projects.main, { type: "tracker", readyForAgents: true })),
          ),
          400,
          "Trackers cannot be marked ready for agents.",
        );
        refusal(
          yield* Effect.flip(
            h.create(
              "admin",
              payload(fx.projects.main, { readyForAgents: true, stateId: fx.states.main.done }),
            ),
          ),
          400,
          "Reopen the issue before marking it ready for agents.",
        );
        refusal(
          yield* Effect.flip(
            h.create(
              "admin",
              payload(fx.projects.main, {
                readyForAgents: true,
                relations: { duplicateOf: fx.issues.related.identifier },
              }),
            ),
          ),
          400,
          "Reopen the issue before marking it ready for agents.",
        );
        const ready = yield* h.create("admin", payload(fx.projects.main, { readyForAgents: true }));
        expect(ready.readyForAgents).toBe(true);
        const assigned = yield* h.create(
          "admin",
          payload(fx.projects.main, { readyForAgents: false, assigneeId: fx.people.assignee }),
        );
        expect(assigned).toMatchObject({ readyForAgents: false, assigneeId: fx.people.assignee });
      }),
    );

    scenario("refuses states, estimates, trackers, planning references and archived parents", (h) =>
      Effect.gen(function* () {
        const fx = h.fx;
        const before = yield* untouched(h);
        refusal(
          yield* Effect.flip(
            h.create("admin", payload(fx.projects.main, { stateId: fx.states.main.duplicate })),
          ),
          400,
          "Select a writable state from this project.",
        );
        refusal(
          yield* Effect.flip(
            h.create(
              "admin",
              payload(fx.projects.main, { type: "tracker", stateId: fx.states.main.todo }),
            ),
          ),
          400,
          "Trackers derive their state and cannot have an estimate.",
        );
        refusal(
          yield* Effect.flip(
            h.create("admin", payload(fx.projects.main, { type: "tracker", estimate: 3 })),
          ),
          400,
          "Trackers derive their state and cannot have an estimate.",
        );
        refusal(
          yield* Effect.flip(h.create("admin", payload(fx.projects.main, { estimate: 4 }))),
          400,
          "Choose an estimate on the project scale.",
        );
        refusal(
          yield* Effect.flip(
            h.create("admin", payload(fx.projects.main, { milestoneId: fx.milestones.alpha })),
          ),
          400,
          "The milestone must belong to this project.",
        );
        refusal(
          yield* Effect.flip(
            h.create("admin", payload(fx.projects.main, { cycleId: fx.cycles.closed })),
          ),
          400,
          "Select a current or upcoming cycle from this project.",
        );
        refusal(
          yield* Effect.flip(h.create("admin", payload(fx.projects.archived))),
          409,
          "Unarchive the project before adding issues.",
        );
        refusal(
          yield* Effect.flip(
            h.create(
              "admin",
              payload(fx.projects.nodup, {
                relations: { duplicateOf: fx.issues.related.identifier },
              }),
            ),
          ),
          409,
          "The project needs a duplicate state.",
        );
        refusal(
          yield* Effect.flip(
            h.create(
              "admin",
              payload(fx.projects.main, { parentId: fx.issues.retired.identifier }),
            ),
          ),
          409,
          "The parent is archived or would create a cycle.",
        );
        refusal(
          yield* Effect.flip(h.create("admin", payload(fx.projects.main, { parentId: id() }))),
          404,
          "Issue not found.",
        );
        refusal(
          yield* Effect.flip(
            h.create(
              "admin",
              payload(fx.projects.main, { description: `![x](nett-media:${id()})` }),
            ),
          ),
          400,
          "A referenced file does not belong to this issue or is unavailable.",
        );
        expect(yield* untouched(h)).toEqual(before);
      }),
    );

    scenario("accepts the planning references, relayed crew and frontend rule it allows", (h) =>
      Effect.gen(function* () {
        const fx = h.fx;
        const planned = yield* h.create(
          "admin",
          payload(fx.projects.main.toUpperCase(), {
            stateId: fx.states.main.todo.toUpperCase(),
            assigneeId: fx.people.assignee.toUpperCase(),
            parentId: fx.issues.parent.id.toUpperCase(),
            milestoneId: fx.milestones.main.toUpperCase(),
            cycleId: fx.cycles.current.toUpperCase(),
          }),
        );
        expect(planned).toMatchObject({
          stateId: fx.states.main.todo,
          assigneeId: fx.people.assignee,
          parent: "MAIN-1",
          milestoneId: fx.milestones.main,
          cycleId: fx.cycles.current,
        });
        refusal(
          yield* Effect.flip(
            h.create(
              "admin",
              payload(fx.projects.main, { relayedCrew: { name: "Crew", model: "m" } }),
            ),
          ),
          400,
          "Only a captain or rear admiral may relay crew work.",
        );
        const relayed = yield* h.create(
          "captain",
          payload(fx.projects.main, { relayedCrew: { name: "Crew", model: "m" } }),
        );
        expect(relayed.relayedCrew).toEqual({ name: "Crew", model: "m" });
        refusal(
          yield* Effect.flip(
            h.create(
              "admin",
              payload(fx.projects.frontend, {
                labelIds: [fx.labels.frontend],
                stateId: fx.states.frontend.started,
              }),
            ),
          ),
          409,
          frontendDesignApprovalRequired,
        );
        const design = yield* h.create(
          "admin",
          payload(fx.projects.frontend, { labelIds: [fx.labels.frontend] }),
        );
        expect(design.labelIds).toEqual([fx.labels.frontend]);
      }),
    );
  });
