import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import { readProject } from "../src/projects";
import * as postgres from "../src/schema";
import type { ProjectLookup } from "../src/stores/project-lookup/lookup";
import { lookupProjectPostgres } from "../src/stores/project-lookup/postgres";
import { projectsScope } from "../src/stores/project-lookup/query";
import { lookupProjectSqlite } from "../src/stores/project-lookup/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase, withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];
type PostgresDatabase = Awaited<ReturnType<typeof isolatedDatabase>>;

const id = () => crypto.randomUUID();

/** Two organisations, a lead in each, and a project in each whose lead is its own. */
interface Fixture {
  readonly org: string;
  readonly otherOrg: string;
  readonly lead: string;
  readonly otherLead: string;
  readonly foreignLead: string;
  readonly homeProject: string;
  readonly otherProject: string;
  readonly foreignProject: string;
}

interface Store {
  seed(): Promise<Fixture>;
  lookup(organisation: string, reference: string): Promise<ProjectLookup | null>;
  close(): Promise<void>;
}

function seedPostgres(db: PgDb) {
  return Effect.gen(function* () {
    const org = id();
    const otherOrg = id();
    const lead = id();
    const otherLead = id();
    const foreignLead = id();
    const homeProject = id();
    const otherProject = id();
    const foreignProject = id();
    yield* db.insert(postgres.organisations).values([
      { id: org, provider: "dev", externalId: `project-lookup-${org}` },
      { id: otherOrg, provider: "dev", externalId: `project-lookup-${otherOrg}` },
    ]);
    yield* db.insert(postgres.users).values([
      { id: lead, organisationId: org, subject: `${lead}@example.com`, displayName: "Ada Lead" },
      {
        id: otherLead,
        organisationId: org,
        subject: `${otherLead}@example.com`,
        displayName: "Bea Other",
        active: false,
      },
      {
        id: foreignLead,
        organisationId: otherOrg,
        subject: `${foreignLead}@example.com`,
        displayName: "Sam Foreign",
      },
    ]);
    yield* db.insert(postgres.projects).values([
      {
        id: homeProject,
        organisationId: org,
        key: "HOM",
        name: "Home project",
        leadId: lead,
        createdByUserId: lead,
        defaultStateId: id(),
      },
      {
        id: otherProject,
        organisationId: org,
        key: "OTH",
        name: "Other project",
        leadId: otherLead,
        createdByUserId: lead,
        defaultStateId: id(),
      },
      {
        id: foreignProject,
        organisationId: otherOrg,
        key: "FOR",
        name: "Foreign project",
        leadId: foreignLead,
        createdByUserId: foreignLead,
        defaultStateId: id(),
      },
    ]);
    return {
      org,
      otherOrg,
      lead,
      otherLead,
      foreignLead,
      homeProject,
      otherProject,
      foreignProject,
    } satisfies Fixture;
  });
}

function seedSqlite(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const org = id();
    const otherOrg = id();
    const lead = id();
    const otherLead = id();
    const foreignLead = id();
    const homeProject = id();
    const otherProject = id();
    const foreignProject = id();
    yield* db.insert(sqlite.organisations).values([
      { id: org, provider: "dev", externalId: `project-lookup-${org}` },
      { id: otherOrg, provider: "dev", externalId: `project-lookup-${otherOrg}` },
    ]);
    yield* db.insert(sqlite.users).values([
      { id: lead, organisationId: org, subject: `${lead}@example.com`, displayName: "Ada Lead" },
      {
        id: otherLead,
        organisationId: org,
        subject: `${otherLead}@example.com`,
        displayName: "Bea Other",
        active: false,
      },
      {
        id: foreignLead,
        organisationId: otherOrg,
        subject: `${foreignLead}@example.com`,
        displayName: "Sam Foreign",
      },
    ]);
    yield* db.insert(sqlite.projects).values([
      {
        id: homeProject,
        organisationId: org,
        key: "HOM",
        name: "Home project",
        leadId: lead,
        createdByUserId: lead,
        defaultStateId: id(),
      },
      {
        id: otherProject,
        organisationId: org,
        key: "OTH",
        name: "Other project",
        leadId: otherLead,
        createdByUserId: lead,
        defaultStateId: id(),
      },
      {
        id: foreignProject,
        organisationId: otherOrg,
        key: "FOR",
        name: "Foreign project",
        leadId: foreignLead,
        createdByUserId: foreignLead,
        defaultStateId: id(),
      },
    ]);
    return {
      org,
      otherOrg,
      lead,
      otherLead,
      foreignLead,
      homeProject,
      otherProject,
      foreignProject,
    } satisfies Fixture;
  });
}

async function sqliteStore(): Promise<Store> {
  const { path, drop } = await isolatedSqliteDatabase();
  return {
    seed: () => Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(path), seedSqlite))),
    lookup: (organisation, reference) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.flatMap(openSqlite(path), (db) =>
            lookupProjectSqlite(db, organisation, reference),
          ),
        ),
      ),
    close: drop,
  };
}

async function postgresStore(database: PostgresDatabase): Promise<Store> {
  const layer = databaseLayer(database.url, 4);
  return {
    seed: () =>
      Effect.runPromise(Effect.flatMap(Database, seedPostgres).pipe(Effect.provide(layer))),
    lookup: (organisation, reference) =>
      Effect.runPromise(
        Effect.flatMap(Database, (db) => lookupProjectPostgres(db, organisation, reference)).pipe(
          Effect.provide(layer),
        ),
      ),
    close: () => database.drop(),
  };
}

function lookupStoreTests(open: () => Promise<Store>) {
  let store: Store;
  let fixture: Fixture;
  beforeAll(async () => {
    store = await open();
    fixture = await store.seed();
  });
  afterAll(async () => {
    await store.close();
  });

  test("finds a project by its key in any letter case", async () => {
    for (const key of ["HOM", "hom", "Hom"]) {
      expect((await store.lookup(fixture.org, key))?.project.id).toBe(fixture.homeProject);
    }
  });

  test("finds a project by its ID in either letter case of the UUID", async () => {
    expect((await store.lookup(fixture.org, fixture.homeProject))?.project.key).toBe("HOM");
    expect((await store.lookup(fixture.org, fixture.homeProject.toUpperCase()))?.project.id).toBe(
      fixture.homeProject,
    );
  });

  test("returns the project's own fields and its settings as the PostgreSQL row has them", async () => {
    expect((await store.lookup(fixture.org, "HOM"))?.project).toMatchObject({
      id: fixture.homeProject,
      organisationId: fixture.org,
      key: "HOM",
      name: "Home project",
      status: "backlog",
      leadId: fixture.lead,
      cycleSettings: {
        enabled: false,
        lengthWeeks: 2,
        startDay: "monday",
        cyclesAhead: 2,
        carryOver: true,
      },
    });
  });

  test("returns the lead of the matched project, active or not", async () => {
    expect((await store.lookup(fixture.org, "HOM"))?.lead).toMatchObject({
      id: fixture.lead,
      organisationId: fixture.org,
      displayName: "Ada Lead",
      active: true,
    });
    expect((await store.lookup(fixture.org, "OTH"))?.lead).toMatchObject({
      id: fixture.otherLead,
      displayName: "Bea Other",
      active: false,
    });
  });

  test("returns null for a key or ID that names no project", async () => {
    expect(await store.lookup(fixture.org, "NOPE")).toBeNull();
    expect(await store.lookup(fixture.org, "not a key")).toBeNull();
    expect(await store.lookup(fixture.org, id())).toBeNull();
  });

  test("does not return another organisation's project, by key or by ID", async () => {
    expect(await store.lookup(fixture.org, "FOR")).toBeNull();
    expect(await store.lookup(fixture.org, fixture.foreignProject)).toBeNull();
    expect(await store.lookup(fixture.otherOrg, "HOM")).toBeNull();
  });
}

describe("project lookup on a migrated SQLite file", () => {
  lookupStoreTests(sqliteStore);
});

test("SQLite finds a mixed list of projects by its indexes", () =>
  withSqlite((db) =>
    Effect.gen(function* () {
      const query = db
        .select()
        .from(sqlite.projects)
        .where(projectsScope(sqlite.projects, id(), [id(), "ONE", "TWO"]))
        .toSQL();
      const plan = yield* db.$client.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${query.sql}`,
        query.params,
      );
      const details = plan.map(({ detail }) => detail).join("\n");
      expect(details).toContain("(organisation_id=? AND id=?)");
      expect(details).toContain("(organisation_id=? AND key=?)");
    }),
  ));

describe.skipIf(!testDatabase)("project lookup on a fresh PostgreSQL database", () => {
  lookupStoreTests(async () => postgresStore(await isolatedDatabase("project_lookup")));
});

function runPostgres<A, E>(url: string, program: Effect.Effect<A, E, Database>) {
  return Effect.runPromise(program.pipe(Effect.provide(databaseLayer(url, 4))));
}

describe.skipIf(!testDatabase)("readProject on a fresh PostgreSQL database", () => {
  let database: PostgresDatabase;
  let fixture: Fixture;

  beforeAll(async () => {
    database = await isolatedDatabase("project_read");
    fixture = await runPostgres(database.url, Effect.flatMap(Database, seedPostgres));
  });
  afterAll(async () => {
    await database.drop();
  });

  const readAs = (userId: string, reference: string) =>
    Effect.gen(function* () {
      const db = yield* Database;
      const [member] = yield* db.select().from(postgres.users).where(eq(postgres.users.id, userId));
      if (!member) return yield* Effect.die("The member was seeded.");
      return yield* readProject(db, member, reference);
    });

  test("returns the matched project and its lead, for a key in any case or an upper-case ID", async () => {
    const byKey = await runPostgres(database.url, readAs(fixture.lead, "hom"));
    expect(byKey).toMatchObject({
      project: { id: fixture.homeProject, key: "HOM" },
      lead: { id: fixture.lead, displayName: "Ada Lead" },
    });
    const byId = await runPostgres(
      database.url,
      readAs(fixture.lead, fixture.homeProject.toUpperCase()),
    );
    expect(byId.project.id).toBe(fixture.homeProject);
  });

  test("fails with a 404 for a missing reference and for a project in another organisation", async () => {
    expect(
      await runPostgres(database.url, Effect.flip(readAs(fixture.lead, "NOPE"))),
    ).toMatchObject({
      status: 404,
      detail: "Project not found.",
    });
    expect(
      await runPostgres(database.url, Effect.flip(readAs(fixture.foreignLead, "HOM"))),
    ).toMatchObject({
      status: 404,
      detail: "Project not found.",
    });
  });
});
