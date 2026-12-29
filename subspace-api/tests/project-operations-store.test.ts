import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { fileURLToPath } from "node:url";
import { and, eq, getTableColumns, inArray } from "drizzle-orm";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import { workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { initiativeProfile } from "../src/initiative-policy";
import { listProjects, listUsers, projectList, takeIssueNumber } from "../src/projects";
import { editProject } from "../src/project-updates";
import * as postgres from "../src/schema";
import { postgresInitiativeAuthorisation } from "../src/stores/initiative-access/postgres";
import { sqliteInitiativeAuthorisation } from "../src/stores/initiative-access/sqlite";
import {
  listCyclesWith,
  listUsersInScopeWith,
  type ProjectInventory,
  projectStatesWith,
  type UserListQuery,
} from "../src/stores/project-inventory/policy";
import { projectInventoryPostgres } from "../src/stores/project-inventory/postgres";
import { projectInventorySqlite } from "../src/stores/project-inventory/sqlite";
import type { ProjectLookup } from "../src/stores/project-lookup/lookup";
import type { IssueNumberRow } from "../src/stores/project-operations/counter";
import {
  listProjectRowsPostgres,
  takeIssueNumberPostgres,
} from "../src/stores/project-operations/postgres";
import {
  listProjectRowsSqlite,
  takeIssueNumberSqlite,
} from "../src/stores/project-operations/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase, withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];
type PostgresDatabase = Awaited<ReturnType<typeof isolatedDatabase>>;
type Take = (
  organisation: string,
  project: string,
) => Effect.Effect<readonly IssueNumberRow[], unknown>;
const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const sqliteModule = fileURLToPath(new URL("../src/db/sqlite.ts", import.meta.url));
const sqliteCounterModule = fileURLToPath(
  new URL("../src/stores/project-operations/sqlite.ts", import.meta.url),
);

/**
 * Deterministic UUIDs, so both databases hold the same rows and their lists compare exactly. The
 * hex letters matter: a case-folding bug is invisible in an all-digit identifier.
 */
const serialBase = 0xabcdef000000;
const at = (index: number) => `00000000-0000-4000-8000-${(serialBase + index).toString(16)}`;

const ids = {
  org: at(100),
  otherOrg: at(101),
  ada: at(200),
  bea: at(201),
  stranger: at(202),
  ALP: at(1),
  BET: at(2),
  GAM: at(3),
  DEL: at(4),
  SAM: at(5),
  SAN: at(6),
  FOR: at(7),
} as const;

type ProjectStatus = "backlog" | "planned" | "started" | "completed";
type Corpus = {
  readonly organisations: readonly { id: string; provider: "dev"; externalId: string }[];
  readonly users: readonly {
    id: string;
    organisationId: string;
    subject: string;
    displayName: string;
    active?: boolean;
  }[];
  readonly projects: readonly {
    id: string;
    organisationId: string;
    key: string;
    name: string;
    status: ProjectStatus;
    leadId: string;
    createdByUserId: string;
    defaultStateId: string;
    createdAt: Date;
    updatedAt: Date;
    archivedAt: Date | null;
    cycleSettings: typeof postgres.projects.$inferSelect.cycleSettings;
  }[];
};

type ProjectKey = "ALP" | "BET" | "GAM" | "DEL" | "SAM" | "SAN" | "FOR";

const projectRow = (
  key: ProjectKey,
  fields: {
    name: string;
    status: ProjectStatus;
    lead: string;
    organisationId?: string;
    archived?: boolean;
  },
): Corpus["projects"][number] => {
  const index = Number.parseInt(ids[key].slice(-12), 16) - serialBase;
  return {
    id: ids[key],
    organisationId: fields.organisationId ?? ids.org,
    key,
    name: fields.name,
    status: fields.status,
    leadId: fields.lead,
    createdByUserId: fields.lead,
    defaultStateId: at(900 + index),
    createdAt: new Date(Date.UTC(2026, 10, 1, 9, index)),
    updatedAt: new Date(Date.UTC(2026, 10, 1, 9, index)),
    archivedAt: fields.archived ? new Date("2026-11-05T12:00:00.000Z") : null,
    cycleSettings: {
      enabled: true,
      lengthWeeks: 3,
      startDay: "friday",
      cyclesAhead: 4,
      carryOver: false,
    },
  };
};

/**
 * Two organisations. Names carry Unicode letters and two equal names, so ordering, ties,
 * case folding and organisation scope each show in the list.
 */
const corpus: Corpus = {
  organisations: [
    { id: ids.org, provider: "dev", externalId: `project-operations-${ids.org}` },
    { id: ids.otherOrg, provider: "dev", externalId: `project-operations-${ids.otherOrg}` },
  ],
  users: [
    { id: ids.ada, organisationId: ids.org, subject: "ada@example.com", displayName: "Ada Lead" },
    {
      id: ids.bea,
      organisationId: ids.org,
      subject: "bea@example.com",
      displayName: "Bea Other",
      active: false,
    },
    {
      id: ids.stranger,
      organisationId: ids.otherOrg,
      subject: "sam@example.com",
      displayName: "Sam Stranger",
    },
  ],
  // Inserted in reverse, so the list's order must come from the shared sort, not from insertion.
  projects: [
    projectRow("FOR", {
      name: "Ångström Foreign",
      status: "started",
      lead: ids.stranger,
      organisationId: ids.otherOrg,
    }),
    projectRow("SAN", { name: "Same", status: "planned", lead: ids.ada }),
    projectRow("SAM", { name: "Same", status: "planned", lead: ids.ada }),
    projectRow("DEL", { name: "alpha beta", status: "completed", lead: ids.ada }),
    projectRow("GAM", { name: "Émile Garden", status: "backlog", lead: ids.ada, archived: true }),
    projectRow("BET", { name: "Zebra Crossing", status: "backlog", lead: ids.bea }),
    projectRow("ALP", { name: "Ångström Åpple", status: "started", lead: ids.ada }),
  ],
};

function seedPostgres(db: PgDb) {
  return Effect.gen(function* () {
    yield* db.insert(postgres.organisations).values([...corpus.organisations]);
    yield* db.insert(postgres.users).values([...corpus.users]);
    yield* db.insert(postgres.projects).values([...corpus.projects]);
  });
}

function seedSqlite(db: SqliteDatabase) {
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values([...corpus.organisations]);
    yield* db.insert(sqlite.users).values([...corpus.users]);
    yield* db.insert(sqlite.projects).values([...corpus.projects]);
  });
}

const support = {
  activeUser: { id: at(205), organisationId: ids.org, subject: "query", displayName: "aaron" },
  states: [
    {
      id: at(410),
      organisationId: ids.org,
      projectId: ids.ALP,
      name: "Done",
      type: "completed" as const,
      position: 0,
    },
    {
      id: at(411),
      organisationId: ids.org,
      projectId: ids.ALP,
      name: "Backlog",
      type: "backlog" as const,
      position: 0,
    },
    {
      id: at(412),
      organisationId: ids.otherOrg,
      projectId: ids.FOR,
      name: "Other backlog",
      type: "backlog" as const,
      position: 0,
    },
  ],
  cycles: [
    {
      id: at(420),
      organisationId: ids.org,
      projectId: ids.ALP,
      number: 1,
      state: "current" as const,
      startDate: "2026-11-02",
      endDate: "2026-11-08",
    },
    {
      id: at(421),
      organisationId: ids.org,
      projectId: ids.BET,
      number: 1,
      state: "current" as const,
      startDate: "2026-11-01",
      endDate: "2026-11-07",
    },
    ...[2, 3, 4, 5].map((number) => ({
      id: at(430 + number),
      organisationId: ids.org,
      projectId: ids.ALP,
      number,
      state: number < 4 ? ("closed" as const) : ("upcoming" as const),
      startDate: "2026-11-09",
      endDate: "2026-11-15",
    })),
    {
      id: at(422),
      organisationId: ids.otherOrg,
      projectId: ids.FOR,
      number: 1,
      state: "closed" as const,
      startDate: "2026-10-01",
      endDate: "2026-10-07",
    },
  ],
};

const directoryFleet = { id: at(503), organisationId: ids.org, slug: "survey", name: "Survey" };
const directoryInitiative = {
  id: at(504),
  organisationId: ids.org,
  name: "Field survey",
  ownerId: support.activeUser.id,
};
const directoryChild = {
  ...directoryInitiative,
  id: at(506),
  name: "Survey results",
  parentId: directoryInitiative.id,
};
const directoryAssignment = {
  organisationId: ids.org,
  initiativeId: directoryInitiative.id,
  fleetId: directoryFleet.id,
};
const directoryAgent = {
  id: at(505),
  organisationId: ids.org,
  subject: "survey-agent",
  displayName: "Abel Agent",
  agentFleetId: directoryFleet.id,
  agentFleet: directoryFleet.slug,
  agentRank: "rearAdmiral" as const,
  agentNameKey: "abel agent",
  agentModel: "example-model",
  registeredById: support.activeUser.id,
};
const directoryContributor = {
  organisationId: ids.org,
  initiativeId: directoryInitiative.id,
  userId: ids.ada,
  role: "contributor" as const,
};

function verifySupportLists(
  inventory: ProjectInventory,
  authorisation: ReturnType<typeof postgresInitiativeAuthorisation>,
) {
  return Effect.gen(function* () {
    const first = yield* projectStatesWith(inventory, ids.org, "alp", { limit: 1 });
    expect(first.items.map(({ name }) => name)).toEqual(["Backlog"]);
    expect(first.items[0]).not.toHaveProperty("nameKey");
    expect(first.nextCursor).not.toBeNull();
    const resumed = yield* projectStatesWith(inventory, ids.org, ids.ALP.toUpperCase(), {
      cursor: first.nextCursor!,
    });
    expect(resumed.items.map(({ name }) => name)).toEqual(["Done"]);
    const wrongScope = yield* Effect.flip(
      projectStatesWith(inventory, ids.org, "BET", { cursor: first.nextCursor! }),
    );
    expect(wrongScope).toMatchObject({ status: 400 });
    expect(yield* Effect.flip(projectStatesWith(inventory, ids.org, ids.FOR, {}))).toMatchObject({
      status: 404,
    });
    const member = (yield* inventory.users(ids.org)).find(({ id }) => id === ids.ada)!;
    const people = yield* listUsersInScopeWith(inventory, member, { limit: 1 }, authorisation);
    expect(people.items.map(({ displayName, kind }) => [displayName, kind])).toEqual([
      ["aaron", "human"],
    ]);
    expect(people.nextCursor).not.toBeNull();
    const next = yield* listUsersInScopeWith(
      inventory,
      member,
      { cursor: people.nextCursor! },
      authorisation,
    );
    expect(next.items.map(({ id }) => id)).toEqual([ids.ada]);
    const cycles = yield* listCyclesWith(inventory, ids.org, {});
    expect(cycles.total).toBe(6);
    expect(cycles.items.map(({ projectId }) => projectId)).toEqual([
      ids.BET,
      ...Array(5).fill(ids.ALP),
    ]);
    const filtered = yield* listCyclesWith(inventory, ids.org, { project: "alp", number: 1 });
    expect(filtered.total).toBe(1);
    const numbered = yield* listCyclesWith(inventory, ids.org, { number: 1, limit: 1 });
    expect(numbered.total).toBe(2);
    const projectPage = yield* listCyclesWith(inventory, ids.org, { project: "alp", limit: 1 });
    expect(projectPage.total).toBe(5);
    const recent = yield* listCyclesWith(inventory, ids.org, { state: "finished", limit: 1 });
    expect(recent.items.map((row) => row.number)).toEqual([3]);
    expect(recent.total).toBe(2);
    const cursor = recent.nextCursor!;
    const older = yield* listCyclesWith(inventory, ids.org, { state: "closed", cursor });
    expect(older.items.map((row) => row.number)).toEqual([2]);
    expect(older.total).toBe(recent.total);
    expect(older.nextCursor).toBeNull();
    for (const filters of [
      { state: "upcoming" as const },
      { state: "closed" as const, number: 2 },
      { project: "ALP", state: "closed" as const },
    ]) {
      expect(
        yield* Effect.flip(listCyclesWith(inventory, ids.org, { ...filters, cursor })),
      ).toMatchObject({ status: 400 });
    }
    const upcoming = yield* listCyclesWith(inventory, ids.org, { state: "upcoming" });
    expect(upcoming.items.map((row) => row.number)).toEqual([4, 5]);
    expect(filtered.items.map(({ projectId }) => projectId)).toEqual([ids.ALP]);
  });
}

function verifyScopedDirectory(
  inventory: ProjectInventory,
  authorisation: ReturnType<typeof postgresInitiativeAuthorisation>,
) {
  return Effect.gen(function* () {
    const member = (yield* inventory.users(ids.org)).find(({ id }) => id === ids.ada)!;
    const list = (query: UserListQuery) =>
      listUsersInScopeWith(inventory, member, query, authorisation);
    const scope = { project: "ALP", kind: "human", limit: 1 } as const;
    expect((yield* list({ ...scope, q: "Da LE" })).items.map((item) => item.id)).toEqual([ids.ada]);
    expect((yield* list({ ...scope, q: "%" })).items).toHaveLength(0);
    expect((yield* list({ ...scope, q: "Stranger" })).items).toHaveLength(0);
    const humans = yield* list(scope);
    expect(humans.items.map(({ id, kind }) => [id, kind])).toEqual([
      [support.activeUser.id, "human"],
    ]);
    expect(humans.nextCursor).not.toBeNull();
    const next = yield* list({ ...scope, project: ids.ALP, cursor: humans.nextCursor! });
    expect(next.items.map(({ id }) => id)).toEqual([ids.ada]);
    expect(next.nextCursor).toBeNull();

    const agents = yield* list({ ...scope, kind: "agent" });
    expect(agents.items.map(({ id, kind }) => [id, kind])).toEqual([[directoryAgent.id, "agent"]]);
    expect(agents.nextCursor).toBeNull();
    const rejected = [
      { ...scope, q: "a" },
      { ...scope, kind: "agent" },
      { ...scope, project: "BET" },
      { ...scope, decisionAssignees: "true" },
    ] as const;
    for (const query of rejected) {
      expect(yield* Effect.flip(list({ ...query, cursor: humans.nextCursor! }))).toMatchObject({
        status: 400,
      });
    }

    const owner = (yield* inventory.users(ids.org)).find(({ id }) => id === support.activeUser.id)!;
    const reviewers = (query: UserListQuery) =>
      listUsersInScopeWith(inventory, owner, query, authorisation);
    const review = { reviewInitiative: directoryChild.id, limit: 1 };
    const first = yield* reviewers(review);
    expect(first.items.map(({ id }) => id)).toEqual([owner.id]);
    expect(first.nextCursor).toBeString();
    const inherited = yield* reviewers({ ...review, cursor: first.nextCursor! });
    expect(inherited.items.map(({ id }) => id)).toEqual([ids.ada]);
    expect(inherited.nextCursor).toBeNull();
    expect((yield* reviewers({ ...review, q: "ada" })).items.map(({ id }) => id)).toEqual([
      ids.ada,
    ]);
    expect(yield* Effect.flip(list(review))).toMatchObject({ status: 404 });
    expect(yield* Effect.flip(reviewers({ reviewInitiative: ids.SAN }))).toMatchObject({
      status: 404,
    });
    for (const change of [
      { project: "ALP" },
      { kind: "agent" },
      { decisionAssignees: "true" },
      { reviewInitiative: directoryInitiative.id, cursor: first.nextCursor! },
      { cursor: humans.nextCursor! },
    ] as const) {
      expect(yield* Effect.flip(reviewers({ ...review, ...change }))).toMatchObject({
        status: 400,
      });
    }

    const decisionScope = { project: "ALP", decisionAssignees: "true", limit: 1 } as const;
    const assignees = yield* list(decisionScope);
    expect(assignees.items.map(({ id }) => id)).toEqual([support.activeUser.id]);
    expect(assignees.nextCursor).not.toBeNull();
    const nextAssignee = yield* list({ ...decisionScope, cursor: assignees.nextCursor! });
    expect(nextAssignee.items.map(({ id }) => id)).toEqual([ids.ada]);
    expect(nextAssignee.nextCursor).toBeNull();
    expect(
      yield* Effect.flip(list({ project: "ALP", cursor: assignees.nextCursor! })),
    ).toMatchObject({ status: 400 });
  });
}

test("SQLite project support lists and directory filters preserve scope and cursor continuation", () =>
  withSqlite((db) =>
    Effect.gen(function* () {
      yield* seedSqlite(db);
      yield* db.insert(sqlite.users).values(support.activeUser);
      yield* db
        .insert(sqlite.states)
        .values(support.states.map((row) => ({ ...row, ...workflowStateNameValues(row) })));
      yield* db.insert(sqlite.cycles).values(support.cycles);
      yield* verifySupportLists(projectInventorySqlite(db), sqliteInitiativeAuthorisation(db));
      yield* db
        .update(sqlite.organisations)
        .set({ initiativeAccessMode: "scoped" })
        .where(eq(sqlite.organisations.id, ids.org));
      yield* db.insert(sqlite.fleets).values(directoryFleet);
      yield* db.insert(sqlite.users).values(directoryAgent);
      yield* db.insert(sqlite.initiatives).values([directoryInitiative, directoryChild]);
      yield* db.insert(sqlite.initiativeFleets).values(directoryAssignment);
      yield* db.insert(sqlite.initiativeMemberships).values(directoryContributor);
      yield* db
        .update(sqlite.projects)
        .set({ initiativeId: directoryInitiative.id })
        .where(
          and(
            eq(sqlite.projects.organisationId, ids.org),
            inArray(sqlite.projects.key, ["ALP", "BET"]),
          ),
        );
      yield* verifyScopedDirectory(projectInventorySqlite(db), sqliteInitiativeAuthorisation(db));
    }),
  ));

test("SQLite scope is applied before paging and rechecked on project writes", () =>
  withSqlite((db) =>
    Effect.gen(function* () {
      yield* seedSqlite(db);
      yield* db.insert(sqlite.users).values(support.activeUser);
      yield* db
        .update(sqlite.organisations)
        .set({ initiativeAccessMode: "scoped" })
        .where(eq(sqlite.organisations.id, ids.org));
      const initiativeId = at(500);
      yield* db.insert(sqlite.initiatives).values({
        id: initiativeId,
        name: "Research",
        organisationId: ids.org,
        ownerId: support.activeUser.id,
      });
      yield* db
        .update(sqlite.projects)
        .set({ initiativeId })
        .where(eq(sqlite.projects.id, ids.ALP));
      const [ada] = yield* db.select().from(sqlite.users).where(eq(sqlite.users.id, ids.ada));
      expect((yield* initiativeProfile(ada!)).accessStatus).toBe("waitingForInitiative");
      expect(yield* Effect.flip(listProjects(ada!, { limit: 1 }))).toMatchObject({ status: 403 });

      yield* db.insert(sqlite.initiativeMemberships).values({
        organisationId: ids.org,
        initiativeId,
        userId: ids.ada,
        role: "viewer",
      });
      expect((yield* initiativeProfile(ada!)).accessStatus).toBe("available");
      const page = yield* listProjects(ada!, { limit: 1 });
      expect(keysOf(page)).toEqual(["ALP"]);
      expect(page.nextCursor).toBeNull();
      const people = yield* listUsers(ada!, { project: "ALP" });
      expect(people.items.map(({ id }) => id)).toEqual([support.activeUser.id, ids.ada]);
      expect(
        yield* Effect.flip(editProject(ada!, "ALP", { fields: { name: "Revised" } })),
      ).toMatchObject({ status: 403 });
    }).pipe(
      Effect.provideService(SelectedDatabase, {
        backend: "sqlite",
        ...sqliteIssueActivity(db, () => Effect.void),
      }),
    ),
  ));

describe.skipIf(!testDatabase)("PostgreSQL project support lists", () => {
  test("preserves scope, ordering, directory filters and cursor continuation", async () => {
    const fixture = await isolatedDatabase("project_support_lists");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* Database;
          yield* seedPostgres(db);
          yield* db.insert(postgres.users).values(support.activeUser);
          yield* db.insert(postgres.states).values(support.states);
          yield* db.insert(postgres.cycles).values(support.cycles);
          yield* verifySupportLists(
            projectInventoryPostgres(db),
            postgresInitiativeAuthorisation(db),
          );
          yield* db
            .update(postgres.organisations)
            .set({ initiativeAccessMode: "scoped" })
            .where(eq(postgres.organisations.id, ids.org));
          yield* db.insert(postgres.fleets).values(directoryFleet);
          yield* db.insert(postgres.users).values(directoryAgent);
          yield* db.insert(postgres.initiatives).values([directoryInitiative, directoryChild]);
          yield* db.insert(postgres.initiativeFleets).values(directoryAssignment);
          yield* db.insert(postgres.initiativeMemberships).values(directoryContributor);
          yield* db
            .update(postgres.projects)
            .set({ initiativeId: directoryInitiative.id })
            .where(
              and(
                eq(postgres.projects.organisationId, ids.org),
                inArray(postgres.projects.key, ["ALP", "BET"]),
              ),
            );
          yield* verifyScopedDirectory(
            projectInventoryPostgres(db),
            postgresInitiativeAuthorisation(db),
          );
        }).pipe(Effect.provide(databaseLayer(fixture.url))),
      );
    } finally {
      await fixture.drop();
    }
  });
});

interface Store {
  rows(organisation: string): Promise<ProjectLookup[]>;
  counter(organisation: string, project: string): Promise<number | undefined>;
  transaction<A>(work: (take: Take) => Effect.Effect<A, unknown>): Promise<A>;
  race(organisation: string, project: string, claims: number): Promise<number[]>;
  close(): Promise<void>;
}

const claimDelay = Effect.sleep(20);

async function sqliteStore(): Promise<Store> {
  const { path, drop } = await isolatedSqliteDatabase();
  await Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(path), seedSqlite)));
  const withDb = <A>(program: (db: SqliteDatabase) => Effect.Effect<A, unknown>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(path), program)));
  return {
    rows: (organisation) => withDb((db) => listProjectRowsSqlite(db, organisation)),
    counter: (organisation, project) =>
      withDb((db) =>
        db
          .select({ next: sqlite.projects.nextIssueNumber })
          .from(sqlite.projects)
          .where(
            and(eq(sqlite.projects.organisationId, organisation), eq(sqlite.projects.id, project)),
          ),
      ).then((rows) => rows[0]?.next),
    transaction: (work) =>
      withDb((db) =>
        db.transaction((tx) =>
          work((organisation, project) => takeIssueNumberSqlite(tx, organisation, project)),
        ),
      ),
    race: async (organisation, project, claims) => {
      // Separate processes contend for the file as real rivals do; one process would block its own thread.
      const startAt = Date.now() + 2000;
      return Promise.all(
        Array.from({ length: claims }, async () => {
          const child = Bun.spawn(
            [process.execPath, "-e", sqliteClaimProgram(path, organisation, project, startAt)],
            { cwd: packageRoot, stdout: "pipe", stderr: "pipe" },
          );
          const [stdout, stderr, exitCode] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            child.exited,
          ]);
          if (exitCode !== 0) throw new Error(`child exited ${exitCode}: ${stderr.trim()}`);
          return Number(stdout.trim());
        }),
      );
    },
    close: drop,
  };
}

function sqliteClaimProgram(path: string, organisation: string, project: string, startAt: number) {
  return `
import { Effect } from "effect";
import { openSqlite } from ${JSON.stringify(sqliteModule)};
import { takeIssueNumberSqlite } from ${JSON.stringify(sqliteCounterModule)};
await Bun.sleep(Math.max(0, ${startAt} - Date.now()));
const rows = await Effect.runPromise(
  Effect.scoped(
    Effect.flatMap(openSqlite(${JSON.stringify(path)}), (db) =>
      db.transaction((tx) =>
        takeIssueNumberSqlite(tx, ${JSON.stringify(organisation)}, ${JSON.stringify(project)}).pipe(
          Effect.flatMap((taken) => Effect.sleep(20).pipe(Effect.as(taken))),
        ),
      ),
    ),
  ),
);
console.log(String(rows[0].nextIssueNumber));
`;
}

async function postgresStore(database: PostgresDatabase): Promise<Store> {
  const layer = databaseLayer(database.url, 8);
  const runPostgres = <A>(program: (db: PgDb) => Effect.Effect<A, unknown>) =>
    Effect.runPromise(Effect.flatMap(Database, program).pipe(Effect.provide(layer)));
  await runPostgres(seedPostgres);
  return {
    rows: (organisation) => runPostgres((db) => listProjectRowsPostgres(db, organisation)),
    counter: (organisation, project) =>
      runPostgres((db) =>
        db
          .select({ next: postgres.projects.nextIssueNumber })
          .from(postgres.projects)
          .where(
            and(
              eq(postgres.projects.organisationId, organisation),
              eq(postgres.projects.id, project),
            ),
          ),
      ).then((rows) => rows[0]?.next),
    transaction: (work) =>
      runPostgres((db) =>
        db.transaction((tx) =>
          work((organisation, project) => takeIssueNumberPostgres(tx, organisation, project)),
        ),
      ),
    race: (organisation, project, claims) =>
      Promise.all(
        Array.from({ length: claims }, () =>
          runPostgres((db) =>
            db.transaction((tx) =>
              takeIssueNumberPostgres(tx, organisation, project).pipe(
                Effect.flatMap((taken) => claimDelay.pipe(Effect.as(taken))),
                Effect.map((taken) => taken[0]?.nextIssueNumber ?? Number.NaN),
              ),
            ),
          ),
        ),
      ),
    close: () => database.drop(),
  };
}

type ListQuery = Parameters<typeof projectList>[2];

/** The shared list over rows a store returned, in the order given. */
function pageOf(rows: readonly ProjectLookup[], organisation: string, query: ListQuery = {}) {
  return Effect.runPromise(projectList(rows, { organisationId: organisation }, query));
}

/** Lists the organisation's projects through a store and the shared list. */
function listOf(store: Store, organisation: string, query: ListQuery = {}) {
  return store.rows(organisation).then((rows) => pageOf(rows, organisation, query));
}

const keysOf = (page: { readonly items: readonly { readonly key: string }[] }) =>
  page.items.map((item) => item.key);

function listingTests(open: () => Promise<Store>, tables: typeof sqlite | typeof postgres) {
  let store: Store;
  beforeAll(async () => {
    store = await open();
  }, 60_000);
  afterAll(async () => {
    await store.close();
  });

  test("lists only the organisation's projects", async () => {
    const keys = (await store.rows(ids.org)).map((row) => row.project.key).sort();
    expect(keys).toEqual(["ALP", "BET", "DEL", "GAM", "SAM", "SAN"]);
  });

  test("returns every native project and lead column, including decoded settings and dates", async () => {
    for (const { project, lead } of await store.rows(ids.org)) {
      expect(Object.keys(project).sort()).toEqual(
        Object.keys(getTableColumns(tables.projects)).sort(),
      );
      expect(Object.keys(lead).sort()).toEqual(Object.keys(getTableColumns(tables.users)).sort());
      expect(project).toMatchObject(corpus.projects.find(({ id }) => id === project.id)!);
      expect(lead).toMatchObject(corpus.users.find(({ id }) => id === project.leadId)!);
      expect(project.createdAt).toBeInstanceOf(Date);
      expect(project.updatedAt).toBeInstanceOf(Date);
    }
  });

  test("pairs each project with its own lead's name and availability", async () => {
    const page = await listOf(store, ids.org, { includeArchived: true });
    expect(page.items.find((item) => item.key === "BET")).toMatchObject({
      leadName: "Bea Other",
      leadAvailable: false,
    });
    expect(page.items.find((item) => item.key === "ALP")).toMatchObject({
      leadName: "Ada Lead",
      leadAvailable: true,
    });
  });

  test("orders by case-insensitive name, and equal names by ID, whatever order the rows arrive in", async () => {
    const rows = await store.rows(ids.org);
    const expected = ["DEL", "SAM", "SAN", "BET", "ALP"];
    expect(keysOf(await pageOf(rows, ids.org))).toEqual(expected);
    expect(keysOf(await pageOf([...rows].reverse(), ids.org))).toEqual(expected);
  });

  test("includes archived projects only when asked", async () => {
    expect(keysOf(await listOf(store, ids.org, { includeArchived: true }))).toEqual([
      "DEL",
      "SAM",
      "SAN",
      "BET",
      "ALP",
      "GAM",
    ]);
  });

  test("filters by status", async () => {
    expect(keysOf(await listOf(store, ids.org, { status: "backlog" }))).toEqual(["BET"]);
  });

  test("searches names and keys with Unicode case folding, without folding accents", async () => {
    expect(keysOf(await listOf(store, ids.org, { q: "ÅNGSTRÖM" }))).toEqual(["ALP"]);
    expect(keysOf(await listOf(store, ids.org, { q: "åpple" }))).toEqual(["ALP"]);
    expect(keysOf(await listOf(store, ids.org, { q: "ALP" }))).toEqual(["DEL", "ALP"]);
    expect(keysOf(await listOf(store, ids.org, { q: "angstrom" }))).toEqual([]);
    expect(keysOf(await listOf(store, ids.org, { q: "ÉMILE", includeArchived: true }))).toEqual([
      "GAM",
    ]);
  });

  test("pages in order, each cursor resuming after the last project of its page", async () => {
    const first = await listOf(store, ids.org, { limit: 2 });
    expect(keysOf(first)).toEqual(["DEL", "SAM"]);
    const second = await listOf(store, ids.org, {
      limit: 2,
      cursor: first.nextCursor ?? undefined,
    });
    expect(keysOf(second)).toEqual(["SAN", "BET"]);
    const third = await listOf(store, ids.org, {
      limit: 2,
      cursor: second.nextCursor ?? undefined,
    });
    expect(keysOf(third)).toEqual(["ALP"]);
    expect(third.nextCursor).toBeNull();
  });

  test("refuses a cursor issued for other filters", async () => {
    const first = await listOf(store, ids.org, { limit: 2 });
    const refused = await store.rows(ids.org).then((rows) =>
      Effect.runPromise(
        Effect.flip(
          projectList(
            rows,
            { organisationId: ids.org },
            {
              limit: 2,
              status: "backlog",
              cursor: first.nextCursor ?? undefined,
            },
          ),
        ),
      ),
    );
    expect(refused).toMatchObject({ status: 400 });
  });
}

function reservationTests(open: () => Promise<Store>) {
  let store: Store;
  beforeEach(async () => {
    store = await open();
  }, 60_000);
  afterEach(async () => {
    await store.close();
  });

  test("reserves the next number and returns the counter it left", async () => {
    const first = await store.transaction((take) => take(ids.org, ids.SAM));
    expect(first).toEqual([{ nextIssueNumber: 2 }]);
    expect(await store.counter(ids.org, ids.SAM)).toBe(2);
    expect(await store.transaction((take) => take(ids.org, ids.SAM.toUpperCase()))).toEqual([
      { nextIssueNumber: 3 },
    ]);
  });

  test("reserves nothing for a project in another organisation", async () => {
    expect(await store.transaction((take) => take(ids.otherOrg, ids.SAM))).toEqual([]);
    expect(await store.counter(ids.org, ids.SAM)).toBe(1);
  });

  test("a rolled-back reservation leaves the counter, and its number is claimed again", async () => {
    const rolledBack = await store
      .transaction((take) => take(ids.org, ids.SAM).pipe(Effect.andThen(Effect.fail("roll back"))))
      .then(
        () => "committed",
        () => "rolled back",
      );
    expect(rolledBack).toBe("rolled back");
    expect(await store.counter(ids.org, ids.SAM)).toBe(1);
    expect(await store.transaction((take) => take(ids.org, ids.SAM))).toEqual([
      { nextIssueNumber: 2 },
    ]);
  });

  test("concurrent reservations each claim one number", async () => {
    const counters = await store.race(ids.org, ids.SAM, 8);
    expect([...counters].sort((a, b) => a - b)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
    expect(await store.counter(ids.org, ids.SAM)).toBe(9);
  }, 60_000);
}

describe("project list on a migrated SQLite file", () => {
  listingTests(sqliteStore, sqlite);
});

describe("issue numbers on a migrated SQLite file", () => {
  reservationTests(sqliteStore);
});

describe.skipIf(!testDatabase)("project list on a fresh PostgreSQL database", () => {
  listingTests(
    async () => postgresStore(await isolatedDatabase("project_operations_list")),
    postgres,
  );
});

describe.skipIf(!testDatabase)("issue numbers on a fresh PostgreSQL database", () => {
  reservationTests(async () => postgresStore(await isolatedDatabase("project_operations_numbers")));
});

describe.skipIf(!testDatabase)(
  "project list and issue numbers through their shared callers",
  () => {
    let database: PostgresDatabase;
    let layer: ReturnType<typeof databaseLayer>;
    const readMember = (userId: string) =>
      Effect.gen(function* () {
        const db = yield* Database;
        const [member] = yield* db
          .select()
          .from(postgres.users)
          .where(eq(postgres.users.id, userId));
        if (!member) return yield* Effect.die("The member was seeded.");
        return member;
      });

    beforeAll(async () => {
      database = await isolatedDatabase("project_operations_callers");
      layer = databaseLayer(database.url, 4);
      await Effect.runPromise(Effect.flatMap(Database, seedPostgres).pipe(Effect.provide(layer)));
    }, 60_000);
    afterAll(async () => {
      await database.drop();
    });

    test("listProjects serves the caller's organisation in list order, one page at a time", async () => {
      const page = await Effect.runPromise(
        Effect.flatMap(readMember(ids.ada), (member) => listProjects(member, { limit: 3 })).pipe(
          Effect.provide(layer),
        ),
      );
      expect(keysOf(page)).toEqual(["DEL", "SAM", "SAN"]);
      expect(page.nextCursor).not.toBeNull();
    });

    test("takeIssueNumber reserves through the caller's transaction and refuses a foreign member", async () => {
      const reserved = await Effect.runPromise(
        Effect.flatMap(Database, (db) =>
          db.transaction((tx) =>
            Effect.flatMap(readMember(ids.ada), (member) => takeIssueNumber(tx, member, ids.SAN)),
          ),
        ).pipe(Effect.provide(layer)),
      );
      expect(reserved).toEqual([{ nextIssueNumber: 2 }]);
      const foreign = await Effect.runPromise(
        Effect.flatMap(readMember(ids.stranger), (member) =>
          Effect.flatMap(Database, (db) => takeIssueNumber(db, member, ids.SAN)),
        ).pipe(Effect.provide(layer)),
      );
      expect(foreign).toEqual([]);
    });
  },
);

describe.skipIf(!testDatabase)("the PostgreSQL and SQLite list results", () => {
  test("are identical for the same corpus under the same shared list", async () => {
    const sqliteSide = await sqliteStore();
    const postgresSide = await postgresStore(await isolatedDatabase("project_operations_parity"));
    try {
      for (const query of [
        {},
        { includeArchived: true, status: "backlog" as const },
        { q: "ÅNGSTRÖM" },
        { limit: 2, includeArchived: true },
      ]) {
        expect(await listOf(sqliteSide, ids.org, query)).toEqual(
          await listOf(postgresSide, ids.org, query),
        );
      }
    } finally {
      await sqliteSide.close();
      await postgresSide.close();
    }
  }, 60_000);
});
