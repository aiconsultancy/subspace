import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { Database as PostgresDatabase, databaseLayer } from "../src/db";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import {
  fleetRepositoriesForbidden,
  fleetRepositoriesPostgres,
  fleetRepositoriesSqlite,
} from "../src/fleet-repositories";
import type { Member } from "../src/identity";
import * as postgres from "../src/schema";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

// One read, two native stores. Every scenario runs against a migrated SQLite file and, when
// TEST_DATABASE_URL is set, a fresh PostgreSQL database holding the same fleets, initiatives,
// projects and repository links. Names are capitalised words, so both engines order them alike.

type PgDb = (typeof PostgresDatabase)["Service"];

const ids = {
  alphaFleet: "00000000-0000-4000-8000-0000000000a1",
  bravoFleet: "00000000-0000-4000-8000-0000000000b1",
  charlieFleet: "00000000-0000-4000-8000-0000000000c1",
  foreignFleet: "00000000-0000-4000-8000-0000000000f1",
  admin: "00000000-0000-4000-8000-000000000101",
  member: "00000000-0000-4000-8000-000000000102",
  alphaCaptain: "00000000-0000-4000-8000-000000000103",
  bravoCaptain: "00000000-0000-4000-8000-000000000104",
  foreignAdmin: "00000000-0000-4000-8000-000000000105",
  programme: "00000000-0000-4000-8000-000000000201",
  track: "00000000-0000-4000-8000-000000000202",
  shared: "00000000-0000-4000-8000-000000000203",
  handover: "00000000-0000-4000-8000-000000000204",
  archived: "00000000-0000-4000-8000-000000000205",
  archivedChild: "00000000-0000-4000-8000-000000000206",
  unassigned: "00000000-0000-4000-8000-000000000207",
  foreignProgramme: "00000000-0000-4000-8000-000000000208",
  app: "00000000-0000-4000-8000-000000000301",
  docs: "00000000-0000-4000-8000-000000000302",
  old: "00000000-0000-4000-8000-000000000303",
  sharedProject: "00000000-0000-4000-8000-000000000304",
  sunset: "00000000-0000-4000-8000-000000000305",
  foreignProject: "00000000-0000-4000-8000-000000000306",
};

type Fixture = typeof ids & { readonly org: string; readonly otherOrg: string };

const fixtureOf = (): Fixture => ({
  ...ids,
  org: crypto.randomUUID(),
  otherOrg: crypto.randomUUID(),
});

const stamp = new Date("2026-01-05T09:00:00.000Z");

const agent = (
  f: Fixture,
  id: string,
  name: string,
  nick: string,
  fleet: string,
  fleetId: string,
) => ({
  id,
  organisationId: f.org,
  subject: `${nick}-${id}@example.com`,
  ...agentNameValues({ name }),
  agentRank: "captain" as const,
  agentFleet: fleet,
  agentFleetId: fleetId,
  agentIrcNick: nick,
  agentModel: "example-model",
  username: nick,
  registeredById: f.admin,
});

const initiative = (
  f: Fixture,
  id: string,
  name: string,
  fields: { parentId?: string; fleetId?: string; archived?: boolean; organisationId?: string },
) => ({
  id,
  organisationId: f.org,
  name,
  ownerId: f.admin,
  status: "active" as const,
  createdAt: stamp,
  updatedAt: stamp,
  ...fields,
});

const project = (
  f: Fixture,
  id: string,
  key: string,
  name: string,
  initiativeId: string,
  fields: { archivedAt?: Date; organisationId?: string; leadId?: string } = {},
) => ({
  id,
  organisationId: f.org,
  key,
  name,
  leadId: f.admin,
  createdByUserId: f.admin,
  status: "started" as const,
  initiativeId,
  defaultStateId: crypto.randomUUID(),
  createdAt: stamp,
  updatedAt: stamp,
  ...(fields.archivedAt ? { archivedAt: fields.archivedAt, archivedByUserId: f.admin } : {}),
  ...fields,
});

/**
 * Alpha owns its programme directly, the track below it by inheritance and the shared initiative
 * as a second fleet. The handover below the programme names only Bravo, so it is not Alpha's.
 * The archived branch, the unassigned initiative and the other organisation's work are not
 * anyone's here.
 */
const seedRows = (f: Fixture) => ({
  organisations: [
    { id: f.org, provider: "dev", externalId: `fleet-repositories-${f.org}` },
    { id: f.otherOrg, provider: "dev", externalId: `fleet-repositories-${f.otherOrg}` },
  ] satisfies (typeof postgres.organisations.$inferInsert)[],
  fleets: [
    { id: f.alphaFleet, organisationId: f.org, slug: "alpha", name: "Alpha fleet", version: 1 },
    { id: f.bravoFleet, organisationId: f.org, slug: "bravo", name: "Bravo fleet", version: 1 },
    { id: f.charlieFleet, organisationId: f.org, slug: "charlie", name: "Charlie", version: 1 },
    {
      id: f.foreignFleet,
      organisationId: f.otherOrg,
      slug: "foreign",
      name: "Foreign fleet",
      version: 1,
    },
  ] satisfies (typeof postgres.fleets.$inferInsert)[],
  users: [
    {
      id: f.admin,
      organisationId: f.org,
      subject: `admin-${f.admin}@example.com`,
      displayName: "Avery Admin",
      role: "admin",
      username: "avery",
    },
    {
      id: f.member,
      organisationId: f.org,
      subject: `member-${f.member}@example.com`,
      displayName: "Bea Member",
      username: "bea",
    },
    agent(f, f.alphaCaptain, "Ada Captain", "ada", "alpha", f.alphaFleet),
    agent(f, f.bravoCaptain, "Cleo Captain", "cleo", "bravo", f.bravoFleet),
    {
      id: f.foreignAdmin,
      organisationId: f.otherOrg,
      subject: `foreign-${f.foreignAdmin}@example.com`,
      displayName: "Fay Foreign",
      role: "admin",
      username: "fay",
    },
  ] satisfies (typeof postgres.users.$inferInsert)[],
  initiatives: [
    initiative(f, f.programme, "Alpha Programme", { fleetId: f.alphaFleet }),
    initiative(f, f.track, "Charlie Track", { parentId: f.programme }),
    initiative(f, f.shared, "Bravo Shared", { fleetId: f.bravoFleet }),
    initiative(f, f.handover, "Delta Handover", { parentId: f.programme, fleetId: f.bravoFleet }),
    initiative(f, f.archived, "Echo Archive", { fleetId: f.alphaFleet, archived: true }),
    initiative(f, f.archivedChild, "Foxtrot Below", { parentId: f.archived }),
    initiative(f, f.unassigned, "Golf Unassigned", {}),
    initiative(f, f.foreignProgramme, "Foreign Programme", {
      fleetId: f.foreignFleet,
      organisationId: f.otherOrg,
    }),
  ].map((row) =>
    row.id === f.foreignProgramme ? { ...row, ownerId: f.foreignAdmin } : row,
  ) satisfies (typeof postgres.initiatives.$inferInsert)[],
  initiativeFleets: [
    { organisationId: f.org, initiativeId: f.programme, fleetId: f.alphaFleet },
    { organisationId: f.org, initiativeId: f.shared, fleetId: f.bravoFleet },
    { organisationId: f.org, initiativeId: f.shared, fleetId: f.alphaFleet },
    { organisationId: f.org, initiativeId: f.handover, fleetId: f.bravoFleet },
    { organisationId: f.org, initiativeId: f.archived, fleetId: f.alphaFleet },
    { organisationId: f.otherOrg, initiativeId: f.foreignProgramme, fleetId: f.foreignFleet },
  ] satisfies (typeof postgres.initiativeFleets.$inferInsert)[],
  projects: [
    project(f, f.app, "APP", "App Build", f.programme),
    project(f, f.docs, "DOC", "Docs Site", f.track),
    project(f, f.old, "OLD", "Old Service", f.programme, { archivedAt: stamp }),
    project(f, f.sharedProject, "SHR", "Shared Library", f.shared),
    project(f, f.sunset, "SUN", "Sunset Work", f.archivedChild),
    project(f, f.foreignProject, "FOR", "Foreign Plan", f.foreignProgramme, {
      organisationId: f.otherOrg,
      leadId: f.foreignAdmin,
    }),
  ].map((row) =>
    row.id === f.foreignProject ? { ...row, createdByUserId: f.foreignAdmin } : row,
  ) satisfies (typeof postgres.projects.$inferInsert)[],
  initiativeRepositories: [
    { organisationId: f.org, initiativeId: f.programme, repository: "acme/app" },
    { organisationId: f.org, initiativeId: f.track, repository: "acme/docs" },
    { organisationId: f.org, initiativeId: f.handover, repository: "acme/bravo-only" },
    { organisationId: f.org, initiativeId: f.archived, repository: "acme/archived" },
    { organisationId: f.org, initiativeId: f.archivedChild, repository: "acme/archived-child" },
    { organisationId: f.org, initiativeId: f.unassigned, repository: "acme/orphan" },
    { organisationId: f.otherOrg, initiativeId: f.foreignProgramme, repository: "acme/foreign" },
  ] satisfies (typeof postgres.initiativeRepositories.$inferInsert)[],
  projectRepositories: [
    { organisationId: f.org, projectId: f.app, repository: "acme/app" },
    { organisationId: f.org, projectId: f.app, repository: "acme/lib" },
    { organisationId: f.org, projectId: f.docs, repository: "acme/lib" },
    { organisationId: f.org, projectId: f.old, repository: "acme/legacy" },
    { organisationId: f.org, projectId: f.sharedProject, repository: "acme/shared" },
    { organisationId: f.org, projectId: f.sunset, repository: "acme/sunset" },
    { organisationId: f.otherOrg, projectId: f.foreignProject, repository: "acme/app" },
  ] satisfies (typeof postgres.projectRepositories.$inferInsert)[],
});

function seedSqlite(db: SqliteDatabase, f: Fixture) {
  const rows = seedRows(f);
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values(rows.organisations);
    yield* db.insert(sqlite.fleets).values(rows.fleets);
    yield* db.insert(sqlite.users).values(rows.users);
    yield* db.insert(sqlite.initiatives).values(rows.initiatives);
    yield* db.insert(sqlite.initiativeFleets).values(rows.initiativeFleets);
    yield* db.insert(sqlite.projects).values(rows.projects);
    yield* db.insert(sqlite.initiativeRepositories).values(rows.initiativeRepositories);
    yield* db.insert(sqlite.projectRepositories).values(rows.projectRepositories);
  });
}

function seedPostgres(db: PgDb, f: Fixture) {
  const rows = seedRows(f);
  return Effect.gen(function* () {
    yield* db.insert(postgres.organisations).values(rows.organisations);
    yield* db.insert(postgres.fleets).values(rows.fleets);
    yield* db.insert(postgres.users).values(rows.users);
    yield* db.insert(postgres.initiatives).values(rows.initiatives);
    yield* db.insert(postgres.initiativeFleets).values(rows.initiativeFleets);
    yield* db.insert(postgres.projects).values(rows.projects);
    yield* db.insert(postgres.initiativeRepositories).values(rows.initiativeRepositories);
    yield* db.insert(postgres.projectRepositories).values(rows.projectRepositories);
  });
}

type Failure = { readonly status: number; readonly detail: string };
type Outcome<A> = { readonly value: A } | { readonly failure: Failure };
type Query = { limit?: number; cursor?: string };
type Page = Effect.Success<ReturnType<typeof fleetRepositoriesSqlite>>;

type Backend = {
  readonly fixture: Fixture;
  member(id: string): Promise<Member>;
  list(member: Member, reference: string, query?: Query): Promise<Outcome<Page>>;
  close(): Promise<void>;
};

const settle = <A>(effect: Effect.Effect<A, unknown>) =>
  effect.pipe(
    Effect.map((value): Outcome<A> => ({ value })),
    Effect.catch((error) => {
      const { status, detail } = error as Failure;
      return Effect.succeed<Outcome<A>>({ failure: { status, detail } });
    }),
  );

const failed = (status: number, detail: string) => ({ failure: { status, detail } });

function valueOf<A>(outcome: Outcome<A>) {
  if ("failure" in outcome) throw new Error(outcome.failure.detail);
  return outcome.value;
}

async function openSqliteBackend(): Promise<Backend> {
  const { path, drop } = await isolatedSqliteDatabase();
  const fixture = fixtureOf();
  const run = <A, E>(use: (db: SqliteDatabase) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(path), use)));
  await run((db) => seedSqlite(db, fixture));
  return {
    fixture,
    member: (id) =>
      run((db) =>
        db
          .select()
          .from(sqlite.users)
          .where(eq(sqlite.users.id, id))
          .pipe(Effect.map(([row]) => row! as Member)),
      ),
    list: (member, reference, query = {}) =>
      run((db) => settle(fleetRepositoriesSqlite(db, member, reference, query))),
    close: drop,
  };
}

async function openPostgresBackend(): Promise<Backend> {
  const database = await isolatedDatabase("fleet_repositories");
  const fixture = fixtureOf();
  const run = <A, E>(use: (db: PgDb) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      Effect.flatMap(PostgresDatabase, use).pipe(Effect.provide(databaseLayer(database.url, 2))),
    );
  await run((db) => seedPostgres(db, fixture));
  return {
    fixture,
    member: (id) =>
      run((db) =>
        db
          .select()
          .from(postgres.users)
          .where(eq(postgres.users.id, id))
          .pipe(Effect.map(([row]) => row! as Member)),
      ),
    list: (member, reference, query = {}) =>
      run((db) => settle(fleetRepositoriesPostgres(db, member, reference, query))),
    close: () => database.drop(),
  };
}

function defineScenarios(getBackend: () => Backend) {
  test("lists a fleet's repositories once, in name order, with what brings each in", async () => {
    const backend = getBackend();
    const f = backend.fixture;
    const captain = await backend.member(f.alphaCaptain);
    const page = valueOf(await backend.list(captain, "alpha"));
    expect(page.nextCursor).toBeNull();
    expect(page.items).toEqual([
      {
        repository: "acme/app",
        url: "https://github.com/acme/app",
        initiatives: [{ id: f.programme, name: "Alpha Programme" }],
        projects: [{ id: f.app, key: "APP", name: "App Build", initiativeId: f.programme }],
      },
      {
        repository: "acme/docs",
        url: "https://github.com/acme/docs",
        initiatives: [{ id: f.track, name: "Charlie Track" }],
        projects: [],
      },
      {
        repository: "acme/lib",
        url: "https://github.com/acme/lib",
        initiatives: [
          { id: f.programme, name: "Alpha Programme" },
          { id: f.track, name: "Charlie Track" },
        ],
        projects: [
          { id: f.app, key: "APP", name: "App Build", initiativeId: f.programme },
          { id: f.docs, key: "DOC", name: "Docs Site", initiativeId: f.track },
        ],
      },
      {
        repository: "acme/shared",
        url: "https://github.com/acme/shared",
        initiatives: [{ id: f.shared, name: "Bravo Shared" }],
        projects: [
          { id: f.sharedProject, key: "SHR", name: "Shared Library", initiativeId: f.shared },
        ],
      },
    ]);
  });

  test("a nearer fleet set replaces the inherited one, and a shared initiative counts for each fleet", async () => {
    const backend = getBackend();
    const f = backend.fixture;
    const captain = await backend.member(f.bravoCaptain);
    const page = valueOf(await backend.list(captain, f.bravoFleet));
    expect(page.items.map(({ repository }) => repository)).toEqual([
      "acme/bravo-only",
      "acme/shared",
    ]);
    expect(page.items[0]!.initiatives).toEqual([{ id: f.handover, name: "Delta Handover" }]);
  });

  test("a fleet with no initiatives has an empty list", async () => {
    const backend = getBackend();
    const admin = await backend.member(backend.fixture.admin);
    expect(valueOf(await backend.list(admin, "charlie"))).toEqual({
      items: [],
      nextCursor: null,
    });
  });

  test("the fleet's agents and organisation administrators may read it, others may not", async () => {
    const backend = getBackend();
    const f = backend.fixture;
    const admin = await backend.member(f.admin);
    const member = await backend.member(f.member);
    const alpha = await backend.member(f.alphaCaptain);
    const bravo = await backend.member(f.bravoCaptain);
    expect(valueOf(await backend.list(admin, "bravo")).items).toHaveLength(2);
    expect(valueOf(await backend.list(alpha, f.alphaFleet.toUpperCase())).items).toHaveLength(4);
    expect(await backend.list(bravo, "alpha")).toEqual(failed(403, fleetRepositoriesForbidden));
    expect(await backend.list(member, "alpha")).toEqual(failed(403, fleetRepositoriesForbidden));
  });

  test("an unknown fleet and another organisation's fleet are not found", async () => {
    const backend = getBackend();
    const f = backend.fixture;
    const admin = await backend.member(f.admin);
    expect(await backend.list(admin, "missing")).toEqual(failed(404, "Fleet not found."));
    expect(await backend.list(admin, f.foreignFleet)).toEqual(failed(404, "Fleet not found."));
    expect(await backend.list(admin, "foreign")).toEqual(failed(404, "Fleet not found."));
  });

  test("pages follow the cursor, which belongs to its fleet", async () => {
    const backend = getBackend();
    const admin = await backend.member(backend.fixture.admin);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = valueOf(await backend.list(admin, "alpha", { limit: 1, cursor }));
      seen.push(...page.items.map(({ repository }) => repository));
      cursor = page.nextCursor ?? undefined;
      if (seen.length === 1) {
        expect(await backend.list(admin, "bravo", { limit: 1, cursor })).toEqual(
          failed(400, "The cursor is invalid for these filters."),
        );
      }
    } while (cursor);
    expect(seen).toEqual(["acme/app", "acme/docs", "acme/lib", "acme/shared"]);
  });
}

describe("fleet repositories on a migrated SQLite file", () => {
  let backend: Backend;
  beforeAll(async () => {
    backend = await openSqliteBackend();
  });
  afterAll(async () => {
    await backend.close();
  });
  defineScenarios(() => backend);
});

describe.skipIf(!testDatabase)("fleet repositories on a fresh PostgreSQL database", () => {
  let backend: Backend;
  beforeAll(async () => {
    backend = await openPostgresBackend();
  });
  afterAll(async () => {
    await backend.close();
  });
  defineScenarios(() => backend);
});
