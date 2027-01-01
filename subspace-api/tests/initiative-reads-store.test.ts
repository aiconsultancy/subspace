import { agentNameValues } from "../src/db/sqlite-agent-name";
import { Database as SqliteFile } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { Database as PostgresDatabase, databaseLayer } from "../src/db";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import * as postgres from "../src/schema";
import {
  listInitiativeProjectsPostgres,
  listInitiativesPostgres,
  memberInitiativesPostgres,
  readInitiativePostgres,
  shellProfilePostgres,
} from "../src/stores/initiative-reads/postgres";
import {
  listInitiativeProjectsSqlite,
  listInitiativesSqlite,
  memberInitiativesSqlite,
  readInitiativeSqlite,
  shellProfileSqlite,
} from "../src/stores/initiative-reads/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

// One read surface, two native stores. Every scenario runs against a migrated SQLite file and a
// fresh PostgreSQL database holding the same organisations, fleets, initiatives and projects. The
// names are capitalised words, so PostgreSQL's locale order and SQLite's bytewise order agree.

type PgDb = (typeof PostgresDatabase)["Service"];

const ids = {
  alphaFleet: "00000000-0000-4000-8000-0000000000a1",
  bravoFleet: "00000000-0000-4000-8000-0000000000b1",
  foreignFleet: "00000000-0000-4000-8000-0000000000f1",
  admin: "00000000-0000-4000-8000-000000000101",
  owner: "00000000-0000-4000-8000-000000000102",
  ada: "00000000-0000-4000-8000-000000000103",
  cleo: "00000000-0000-4000-8000-000000000104",
  foreignUser: "00000000-0000-4000-8000-000000000105",
  alpha: "00000000-0000-4000-8000-000000000201",
  child: "00000000-0000-4000-8000-000000000202",
  grand: "00000000-0000-4000-8000-000000000203",
  bravo: "00000000-0000-4000-8000-000000000204",
  completed: "00000000-0000-4000-8000-000000000205",
  archivedRoot: "00000000-0000-4000-8000-000000000206",
  archivedChild: "00000000-0000-4000-8000-000000000207",
  foreignProgramme: "00000000-0000-4000-8000-000000000208",
  aardvark: "00000000-0000-4000-8000-000000000209",
  ben: "00000000-0000-4000-8000-000000000301",
  cara: "00000000-0000-4000-8000-000000000302",
  launch: "00000000-0000-4000-8000-000000000401",
  harden: "00000000-0000-4000-8000-000000000402",
  research: "00000000-0000-4000-8000-000000000403",
  spike: "00000000-0000-4000-8000-000000000404",
  old: "00000000-0000-4000-8000-000000000405",
  bravoPlan: "00000000-0000-4000-8000-000000000406",
  echo: "00000000-0000-4000-8000-000000000407",
  foreignPlan: "00000000-0000-4000-8000-000000000408",
};

type Fixture = typeof ids & { readonly org: string; readonly otherOrg: string };

const fixtureOf = (): Fixture => ({
  ...ids,
  org: crypto.randomUUID(),
  otherOrg: crypto.randomUUID(),
});

const stamp = new Date("2026-01-05T09:00:00.000Z");

const seedRows = (f: Fixture) => ({
  organisations: [
    { id: f.org, provider: "dev", externalId: `initiative-reads-${f.org}` },
    { id: f.otherOrg, provider: "dev", externalId: `initiative-reads-${f.otherOrg}` },
  ] satisfies (typeof postgres.organisations.$inferInsert)[],
  fleets: [
    { id: f.alphaFleet, organisationId: f.org, slug: "alpha", name: "Alpha fleet", version: 1 },
    { id: f.bravoFleet, organisationId: f.org, slug: "bravo", name: "Bravo fleet", version: 1 },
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
      id: f.owner,
      organisationId: f.org,
      subject: `owner-${f.owner}@example.com`,
      displayName: "Bea Owner",
      username: "bea",
    },
    {
      id: f.ada,
      organisationId: f.org,
      subject: `ada-${f.ada}@example.com`,
      ...agentNameValues({ name: "Ada Captain" }),
      agentRank: "captain",
      agentFleet: "alpha",
      agentFleetId: f.alphaFleet,
      agentIrcNick: "ada",
      agentModel: "example-model",
      username: "ada",
      registeredById: f.admin,
    },
    {
      id: f.cleo,
      organisationId: f.org,
      subject: `cleo-${f.cleo}@example.com`,
      ...agentNameValues({ name: "Cleo Captain" }),
      active: false,
      agentRank: "captain",
      agentFleet: "bravo",
      agentFleetId: f.bravoFleet,
      agentIrcNick: "cleo",
      agentModel: "example-model",
      username: "cleo",
      registeredById: f.admin,
    },
    {
      id: f.foreignUser,
      organisationId: f.otherOrg,
      subject: `foreign-${f.foreignUser}@example.com`,
      displayName: "Fay Foreign",
      role: "admin",
      username: "fay",
    },
  ] satisfies (typeof postgres.users.$inferInsert)[],
  initiatives: [
    {
      id: f.alpha,
      organisationId: f.org,
      name: "Alpha Programme",
      channels: "#alpha-programme",
      description: "Alpha root",
      ownerId: f.admin,
      fleetId: f.alphaFleet,
      version: 2,
      status: "active",
      targetDate: "2026-06-30",
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: f.child,
      organisationId: f.org,
      name: "Charlie Track",
      ownerId: f.owner,
      parentId: f.alpha,
      status: "active",
      targetDate: "2026-03-31",
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: f.grand,
      organisationId: f.org,
      name: "Delta Stream",
      ownerId: f.admin,
      parentId: f.child,
      status: "planned",
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: f.bravo,
      organisationId: f.org,
      name: "Bravo Programme",
      channels: "#bravo",
      ownerId: f.cleo,
      fleetId: f.bravoFleet,
      status: "planned",
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: f.completed,
      organisationId: f.org,
      name: "Golf Complete",
      ownerId: f.admin,
      status: "completed",
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: f.archivedRoot,
      organisationId: f.org,
      name: "Echo Archive",
      ownerId: f.admin,
      status: "canceled",
      archived: true,
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: f.archivedChild,
      organisationId: f.org,
      name: "Foxtrot Archived Track",
      ownerId: f.owner,
      parentId: f.archivedRoot,
      status: "active",
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: f.foreignProgramme,
      organisationId: f.otherOrg,
      name: "Foreign Programme",
      ownerId: f.foreignUser,
      fleetId: f.foreignFleet,
      status: "active",
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      // Inserted last but named first: a fleet agent's list must still come back in name order.
      id: f.aardvark,
      organisationId: f.org,
      name: "Aardvark Track",
      ownerId: f.owner,
      parentId: f.alpha,
      status: "planned",
      createdAt: stamp,
      updatedAt: stamp,
    },
  ] satisfies (typeof postgres.initiatives.$inferInsert)[],
  memberships: [
    { organisationId: f.org, initiativeId: f.child, userId: f.owner },
    { organisationId: f.org, initiativeId: f.archivedRoot, userId: f.owner },
    { organisationId: f.org, initiativeId: f.bravo, userId: f.admin },
    { organisationId: f.otherOrg, initiativeId: f.foreignProgramme, userId: f.foreignUser },
  ] satisfies (typeof postgres.initiativeMemberships.$inferInsert)[],
  stakeholders: [
    {
      id: f.cara,
      organisationId: f.org,
      initiativeId: f.alpha,
      name: "Cara Lead",
      role: "Lead",
      teamsHandle: "cara",
    },
    {
      id: f.ben,
      organisationId: f.org,
      initiativeId: f.alpha,
      name: "Ben Sponsor",
      role: "Sponsor",
      slackHandle: "ben",
    },
  ] satisfies (typeof postgres.initiativeStakeholders.$inferInsert)[],
  projects: [
    {
      id: f.launch,
      organisationId: f.org,
      key: "ALP",
      name: "Alpha Launch",
      leadId: f.admin,
      createdByUserId: f.admin,
      status: "started",
      health: "onTrack",
      initiativeId: f.alpha,
      defaultStateId: crypto.randomUUID(),
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: f.harden,
      organisationId: f.org,
      key: "AHD",
      name: "Alpha Hardening",
      leadId: f.owner,
      createdByUserId: f.admin,
      status: "completed",
      health: "onTrack",
      initiativeId: f.child,
      defaultStateId: crypto.randomUUID(),
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: f.research,
      organisationId: f.org,
      key: "DEL",
      name: "Delta Research",
      leadId: f.admin,
      createdByUserId: f.admin,
      status: "planned",
      health: "offTrack",
      initiativeId: f.grand,
      defaultStateId: crypto.randomUUID(),
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: f.spike,
      organisationId: f.org,
      key: "DSP",
      name: "Delta Spike",
      leadId: f.admin,
      createdByUserId: f.admin,
      status: "started",
      health: "atRisk",
      initiativeId: f.grand,
      defaultStateId: crypto.randomUUID(),
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: f.old,
      organisationId: f.org,
      key: "DOL",
      name: "Delta Old",
      leadId: f.admin,
      createdByUserId: f.admin,
      status: "canceled",
      initiativeId: f.grand,
      archivedAt: stamp,
      archivedByUserId: f.admin,
      defaultStateId: crypto.randomUUID(),
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: f.bravoPlan,
      organisationId: f.org,
      key: "BRP",
      name: "Bravo Plan",
      leadId: f.cleo,
      createdByUserId: f.admin,
      status: "backlog",
      initiativeId: f.bravo,
      defaultStateId: crypto.randomUUID(),
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: f.echo,
      organisationId: f.org,
      key: "ECH",
      name: "Echo Sunset",
      leadId: f.owner,
      createdByUserId: f.owner,
      status: "started",
      initiativeId: f.archivedChild,
      defaultStateId: crypto.randomUUID(),
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: f.foreignPlan,
      organisationId: f.otherOrg,
      key: "FOR",
      name: "Foreign Plan",
      leadId: f.foreignUser,
      createdByUserId: f.foreignUser,
      status: "started",
      initiativeId: f.foreignProgramme,
      defaultStateId: crypto.randomUUID(),
      createdAt: stamp,
      updatedAt: stamp,
    },
  ] satisfies (typeof postgres.projects.$inferInsert)[],
});

function seedSqlite(db: SqliteDatabase, f: Fixture) {
  return Effect.gen(function* () {
    const rows = seedRows(f);
    yield* db.insert(sqlite.organisations).values(rows.organisations);
    yield* db.insert(sqlite.fleets).values(rows.fleets);
    yield* db.insert(sqlite.users).values(rows.users);
    yield* db.insert(sqlite.initiatives).values(rows.initiatives);
    yield* db.insert(sqlite.initiativeMemberships).values(rows.memberships);
    yield* db.insert(sqlite.initiativeStakeholders).values(rows.stakeholders);
    yield* db.insert(sqlite.projects).values(rows.projects);
  });
}

function seedPostgres(db: PgDb, f: Fixture) {
  return Effect.gen(function* () {
    const rows = seedRows(f);
    yield* db.insert(postgres.organisations).values(rows.organisations);
    yield* db.insert(postgres.fleets).values(rows.fleets);
    yield* db.insert(postgres.users).values(rows.users);
    yield* db.insert(postgres.initiatives).values(rows.initiatives);
    yield* db.insert(postgres.initiativeMemberships).values(rows.memberships);
    yield* db.insert(postgres.initiativeStakeholders).values(rows.stakeholders);
    yield* db.insert(postgres.projects).values(rows.projects);
  });
}

type Failure = { readonly status: number; readonly detail: string };
type Outcome<A> = { readonly value: A } | { readonly failure: Failure };
type ListQuery = Parameters<typeof listInitiativesSqlite>[2];
type ProjectQuery = { scope?: "all" | "direct"; limit?: number; cursor?: string };
type Membership = Effect.Success<ReturnType<typeof memberInitiativesSqlite>>;
type Listing = Effect.Success<ReturnType<typeof listInitiativesSqlite>>;
type Shell = Effect.Success<ReturnType<typeof shellProfileSqlite>>;
type Detail = Effect.Success<ReturnType<typeof readInitiativeSqlite>>;
type Projects = Effect.Success<ReturnType<typeof listInitiativeProjectsSqlite>>;

type Backend = {
  readonly fixture: Fixture;
  member(id: string): Promise<Member>;
  memberInitiatives(member: Member): Promise<Outcome<Membership>>;
  list(member: Member, query: ListQuery): Promise<Outcome<Listing>>;
  shell(member: Member): Promise<Outcome<Shell>>;
  detail(member: Member, id: string): Promise<Outcome<Detail>>;
  projects(member: Member, id: string, query?: ProjectQuery): Promise<Outcome<Projects>>;
  close(): Promise<void>;
};

const failureOf = (error: unknown): Failure => {
  const { status, detail } = error as Failure;
  return { status, detail };
};

const settle = <A>(effect: Effect.Effect<A, unknown>) =>
  effect.pipe(
    Effect.map((value): Outcome<A> => ({ value })),
    Effect.catch((error) => Effect.succeed<Outcome<A>>({ failure: failureOf(error) })),
  );

const failed = (status: number, detail: string) => ({ failure: { status, detail } });

function valueOf<A>(outcome: Outcome<A>) {
  if ("failure" in outcome) throw new Error(outcome.failure.detail);
  return outcome.value;
}

async function openSqliteBackend() {
  const { path, drop } = await isolatedSqliteDatabase();
  const fixture = fixtureOf();
  await Effect.runPromise(
    Effect.scoped(Effect.flatMap(openSqlite(path), (db) => seedSqlite(db, fixture))),
  );
  const run = <A, E>(use: (db: SqliteDatabase) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(path), use)));
  const backend: Backend = {
    fixture,
    member: (id) =>
      run((db) =>
        db
          .select()
          .from(sqlite.users)
          .where(eq(sqlite.users.id, id))
          .pipe(Effect.map(([row]) => row!)),
      ),
    memberInitiatives: (member) => run((db) => settle(memberInitiativesSqlite(db, member))),
    list: (member, query) => run((db) => settle(listInitiativesSqlite(db, member, query))),
    shell: (member) => run((db) => settle(shellProfileSqlite(db, member))),
    detail: (member, id) => run((db) => settle(readInitiativeSqlite(db, member, id))),
    projects: (member, id, query = {}) =>
      run((db) => settle(listInitiativeProjectsSqlite(db, member, id, query))),
    close: drop,
  };
  return { backend, path };
}

async function openPostgresBackend() {
  const database = await isolatedDatabase("initiative_reads");
  const fixture = fixtureOf();
  await Effect.runPromise(
    Effect.flatMap(PostgresDatabase, (db) => seedPostgres(db, fixture)).pipe(
      Effect.provide(databaseLayer(database.url, 2)),
    ),
  );
  const run = <A, E>(use: (db: PgDb) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      Effect.flatMap(PostgresDatabase, use).pipe(Effect.provide(databaseLayer(database.url, 2))),
    );
  const backend: Backend = {
    fixture,
    member: (id) =>
      run((db) =>
        db
          .select()
          .from(postgres.users)
          .where(eq(postgres.users.id, id))
          .pipe(Effect.map(([row]) => row!)),
      ),
    memberInitiatives: (member) => run((db) => settle(memberInitiativesPostgres(db, member))),
    list: (member, query) => run((db) => settle(listInitiativesPostgres(db, member, query))),
    shell: (member) => run((db) => settle(shellProfilePostgres(db, member))),
    detail: (member, id) => run((db) => settle(readInitiativePostgres(db, member, id))),
    projects: (member, id, query = {}) =>
      run((db) => settle(listInitiativeProjectsPostgres(db, member, id, query))),
    close: () => database.drop(),
  };
  return { backend };
}

const stakeholders = (f: Fixture) => [
  {
    id: f.ben,
    name: "Ben Sponsor",
    role: "Sponsor",
    slackHandle: "ben",
    teamsHandle: null,
    userId: null,
  },
  {
    id: f.cara,
    name: "Cara Lead",
    role: "Lead",
    slackHandle: null,
    teamsHandle: "cara",
    userId: null,
  },
];

function defineScenarios(getBackend: () => Backend) {
  test("lists memberships in name order, with a fleet's agents seeing its initiatives", async () => {
    const backend = getBackend();
    const f = backend.fixture;
    const ada = valueOf(await backend.memberInitiatives(await backend.member(f.ada)));
    expect(ada.items.map(({ id }) => id)).toEqual([f.aardvark, f.alpha, f.child, f.grand]);
    expect(ada.items[0]).toEqual(
      expect.objectContaining({
        id: f.aardvark,
        name: "Aardvark Track",
        fleetId: null,
        fleet: null,
      }),
    );
    expect(ada.items[1]).toEqual({
      id: f.alpha,
      name: "Alpha Programme",
      channels: "#alpha-programme",
      fleetId: f.alphaFleet,
      fleetIds: [f.alphaFleet],
      effectiveFleetIds: [f.alphaFleet],
      stakeholders: stakeholders(f),
      fleet: expect.objectContaining({ id: f.alphaFleet, name: "Alpha fleet" }),
      access: {
        role: null,
        source: "organisation",
        fromInitiativeId: null,
        canEditWork: true,
        canManageSettings: false,
        canManageMembers: false,
        canTransferOwnership: false,
      },
    });
    expect(ada.items[2]).toEqual(
      expect.objectContaining({ id: f.child, fleetId: null, fleet: null }),
    );

    const owner = valueOf(await backend.memberInitiatives(await backend.member(f.owner)));
    expect(owner.items.map(({ id }) => id)).toEqual([f.child]);
    const admin = valueOf(await backend.memberInitiatives(await backend.member(f.admin)));
    expect(admin.items.map(({ id }) => id)).toEqual([f.bravo]);
    const cleo = valueOf(await backend.memberInitiatives(await backend.member(f.cleo)));
    expect(cleo.items.map(({ id }) => id)).toEqual([f.bravo]);
  });

  test("pages the hierarchy in path order and refuses a cursor from another scope", async () => {
    const backend = getBackend();
    const f = backend.fixture;
    const admin = await backend.member(f.admin);
    const all = valueOf(await backend.list(admin, {}));
    expect(all.items.map(({ id }) => id)).toEqual([
      f.alpha,
      f.child,
      f.grand,
      f.aardvark,
      f.bravo,
      f.completed,
    ]);
    expect(all.totalCount).toBe(6);
    expect(all.maxLevel).toBe(3);
    expect(all.nextCursor).toBeNull();

    const first = valueOf(await backend.list(admin, { limit: 2 }));
    expect(first.items.map(({ id }) => id)).toEqual([f.alpha, f.child]);
    expect(first.nextCursor).not.toBeNull();
    const second = valueOf(await backend.list(admin, { limit: 2, cursor: first.nextCursor! }));
    expect(second.items.map(({ id }) => id)).toEqual([f.grand, f.aardvark]);
    expect(second.nextCursor).not.toBeNull();
    const third = valueOf(await backend.list(admin, { limit: 2, cursor: second.nextCursor! }));
    expect(third.items.map(({ id }) => id)).toEqual([f.bravo, f.completed]);
    expect(third.nextCursor).toBeNull();

    expect(
      await backend.list(admin, { includeArchived: true, limit: 2, cursor: first.nextCursor! }),
    ).toEqual(failed(400, "The cursor is invalid for these filters."));
    expect(
      await backend.list(await backend.member(f.foreignUser), { cursor: first.nextCursor! }),
    ).toEqual(failed(400, "The cursor is invalid for these filters."));
    expect(await backend.list(admin, { cursor: "not-a-cursor" })).toEqual(
      failed(400, "The cursor is invalid for these filters."),
    );
  });

  test("includes archived branches only when asked, with their ancestor flags", async () => {
    const backend = getBackend();
    const f = backend.fixture;
    const admin = await backend.member(f.admin);
    const all = valueOf(await backend.list(admin, { includeArchived: true }));
    expect(all.items.map(({ id }) => id)).toEqual([
      f.alpha,
      f.child,
      f.grand,
      f.aardvark,
      f.bravo,
      f.completed,
      f.archivedRoot,
      f.archivedChild,
    ]);
    expect(all.totalCount).toBe(8);
    const memberships = valueOf(await backend.memberInitiatives(admin));
    expect(valueOf(await backend.shell(admin))).toHaveProperty("directory", {
      items: all.items,
      memberIds: memberships.items.map(({ id }) => id),
    });
    expect(all.items.at(-1)).toEqual(
      expect.objectContaining({
        id: f.archivedChild,
        archived: false,
        ancestorArchived: true,
        level: 2,
        path: [{ id: f.archivedRoot, name: "Echo Archive", archived: true }],
      }),
    );
    expect(
      valueOf(
        await backend.list(admin, { rootId: f.archivedRoot, includeArchived: true }),
      ).items.map(({ id }) => id),
    ).toEqual([f.archivedChild]);
    expect(valueOf(await backend.list(admin, { rootId: f.archivedRoot })).totalCount).toBe(0);
  });

  test("filters flat by status, owner and search, in target-date order", async () => {
    const backend = getBackend();
    const f = backend.fixture;
    const admin = await backend.member(f.admin);
    const active = valueOf(await backend.list(admin, { status: "active" }));
    expect(active.items.map(({ id }) => id)).toEqual([f.child, f.alpha]);
    expect(active.totalCount).toBe(2);
    expect(active.maxLevel).toBe(2);

    const activeWithArchived = valueOf(
      await backend.list(admin, { status: "active", includeArchived: true }),
    );
    expect(activeWithArchived.items.map(({ id }) => id)).toEqual([
      f.child,
      f.alpha,
      f.archivedChild,
    ]);

    expect(
      valueOf(await backend.list(admin, { ownerId: f.admin })).items.map(({ id }) => id),
    ).toEqual([f.alpha, f.grand, f.completed]);
    expect(
      valueOf(await backend.list(admin, { status: "planned" })).items.map(({ id }) => id),
    ).toEqual([f.grand, f.bravo, f.aardvark]);
    expect(
      valueOf(await backend.list(admin, { search: "PROGRAMME" })).items.map(({ id }) => id),
    ).toEqual([f.alpha, f.bravo]);
    expect(
      valueOf(await backend.list(admin, { search: "track" })).items.map(({ id }) => id),
    ).toEqual([f.child, f.aardvark]);
  });

  test("filters assignable and root scopes, and refuses an unknown root", async () => {
    const backend = getBackend();
    const f = backend.fixture;
    const admin = await backend.member(f.admin);
    const assignable = valueOf(await backend.list(admin, { assignable: true }));
    expect(assignable.items.map(({ id }) => id)).toEqual([
      f.alpha,
      f.child,
      f.grand,
      f.aardvark,
      f.bravo,
    ]);
    expect(assignable.maxLevel).toBe(3);

    const underAlpha = valueOf(await backend.list(admin, { rootId: f.alpha }));
    expect(underAlpha.items.map(({ id }) => id)).toEqual([f.child, f.grand, f.aardvark]);
    expect(underAlpha.totalCount).toBe(3);

    const underBravo = valueOf(await backend.list(admin, { rootId: f.bravo }));
    expect(underBravo.items).toEqual([]);
    expect(underBravo.totalCount).toBe(0);

    expect(await backend.list(admin, { rootId: f.foreignProgramme })).toEqual(
      failed(404, "Root initiative not found."),
    );
  });

  test("maps the detail with its path, level, child count and project roll-ups", async () => {
    const backend = getBackend();
    const f = backend.fixture;
    const admin = await backend.member(f.admin);
    const created = stamp.toISOString();

    expect(valueOf(await backend.detail(admin, f.alpha))).toEqual({
      id: f.alpha,
      name: "Alpha Programme",
      channels: "#alpha-programme",
      fleetId: f.alphaFleet,
      fleetIds: [f.alphaFleet],
      effectiveFleetIds: [f.alphaFleet],
      stakeholders: stakeholders(f),
      fleet: expect.objectContaining({ id: f.alphaFleet, captainNames: ["Ada Captain"] }),
      access: {
        role: null,
        source: "organisationAdmin",
        fromInitiativeId: null,
        canEditWork: true,
        canManageSettings: true,
        canManageMembers: true,
        canTransferOwnership: true,
      },
      parentId: null,
      path: [],
      level: 1,
      childCount: 2,
      status: "active",
      ownerId: f.admin,
      ownerName: "Avery Admin",
      ownerAvailable: true,
      targetDate: "2026-06-30",
      archived: false,
      ancestorArchived: false,
      rollUp: {
        projectCount: 4,
        completedCount: 1,
        openHealth: { offTrack: 1, atRisk: 1, onTrack: 1, noUpdate: 0 },
      },
      version: 2,
      createdAt: created,
      updatedAt: created,
      description: "Alpha root",
      directProjectCount: 1,
      today: expect.any(String),
    });

    expect(valueOf(await backend.detail(admin, f.grand))).toEqual(
      expect.objectContaining({
        id: f.grand,
        parentId: f.child,
        fleetId: null,
        fleet: null,
        path: [
          { id: f.alpha, name: "Alpha Programme", archived: false },
          { id: f.child, name: "Charlie Track", archived: false },
        ],
        level: 3,
        childCount: 0,
        ancestorArchived: false,
        rollUp: {
          projectCount: 2,
          completedCount: 0,
          openHealth: { offTrack: 1, atRisk: 1, onTrack: 0, noUpdate: 0 },
        },
        directProjectCount: 2,
      }),
    );

    expect(valueOf(await backend.detail(admin, f.archivedChild))).toEqual(
      expect.objectContaining({
        id: f.archivedChild,
        archived: false,
        ancestorArchived: true,
        path: [{ id: f.archivedRoot, name: "Echo Archive", archived: true }],
        ownerName: "Bea Owner",
        rollUp: {
          projectCount: 1,
          completedCount: 0,
          openHealth: { offTrack: 0, atRisk: 0, onTrack: 0, noUpdate: 1 },
        },
        directProjectCount: 1,
      }),
    );

    expect(valueOf(await backend.detail(admin, f.bravo))).toEqual(
      expect.objectContaining({
        ownerName: "Cleo Captain",
        ownerAvailable: false,
        fleetId: f.bravoFleet,
        fleet: expect.objectContaining({ name: "Bravo fleet" }),
        rollUp: expect.objectContaining({ projectCount: 1 }),
      }),
    );
  });

  test("returns nothing for a missing or foreign initiative", async () => {
    const backend = getBackend();
    const f = backend.fixture;
    const admin = await backend.member(f.admin);
    const foreign = await backend.member(f.foreignUser);
    const missing = "00000000-0000-4000-8000-0000000000ff";
    expect(await backend.detail(admin, missing)).toEqual(failed(404, "Initiative not found."));
    expect(await backend.detail(admin, f.foreignProgramme)).toEqual(
      failed(404, "Initiative not found."),
    );
    expect(await backend.detail(foreign, f.alpha)).toEqual(failed(404, "Initiative not found."));
    expect(await backend.projects(admin, f.foreignProgramme)).toEqual(
      failed(404, "Initiative not found."),
    );
    expect(await backend.projects(admin, missing)).toEqual(failed(404, "Initiative not found."));
  });

  test("keeps foreign organisations out of memberships, lists and project pages", async () => {
    const backend = getBackend();
    const f = backend.fixture;
    const foreign = await backend.member(f.foreignUser);
    expect(valueOf(await backend.memberInitiatives(foreign)).items.map(({ id }) => id)).toEqual([
      f.foreignProgramme,
    ]);
    expect(valueOf(await backend.list(foreign, {})).items.map(({ id }) => id)).toEqual([
      f.foreignProgramme,
    ]);
    expect(
      valueOf(await backend.projects(foreign, f.foreignProgramme)).items.map(({ id }) => id),
    ).toEqual([f.foreignPlan]);
    const admin = await backend.member(f.admin);
    expect(valueOf(await backend.memberInitiatives(admin)).items.map(({ id }) => id)).toEqual([
      f.bravo,
    ]);
  });

  test("lists an initiative's projects in name order, with scope, paging and cursor scope", async () => {
    const backend = getBackend();
    const f = backend.fixture;
    const admin = await backend.member(f.admin);
    const all = valueOf(await backend.projects(admin, f.alpha));
    expect(all.items.map(({ id }) => id)).toEqual([f.harden, f.launch, f.research, f.spike]);
    expect(all.items[1]).toMatchObject({
      key: "ALP",
      name: "Alpha Launch",
      leadId: f.admin,
      leadName: "Avery Admin",
      leadAvailable: true,
      status: "started",
      health: "onTrack",
      initiativeId: f.alpha,
      archived: false,
      archivedAt: null,
      version: 1,
    });
    expect(all.totalCount).toBe(4);
    expect(all.directCount).toBe(1);
    expect(all.nextCursor).toBeNull();
    expect(all.groups).toEqual([
      {
        id: f.alpha,
        name: "Alpha Programme",
        status: "active",
        archived: false,
        ancestorArchived: false,
        path: [],
      },
      {
        id: f.child,
        name: "Charlie Track",
        status: "active",
        archived: false,
        ancestorArchived: false,
        path: [],
      },
      {
        id: f.grand,
        name: "Delta Stream",
        status: "planned",
        archived: false,
        ancestorArchived: false,
        path: [{ id: f.child, name: "Charlie Track", archived: false }],
      },
    ]);

    const direct = valueOf(await backend.projects(admin, f.alpha, { scope: "direct" }));
    expect(direct.items.map(({ id }) => id)).toEqual([f.launch]);
    expect(direct.totalCount).toBe(1);
    expect(direct.groups.map(({ id }) => id)).toEqual([f.alpha]);

    const grand = valueOf(await backend.projects(admin, f.grand));
    expect(grand.items.map(({ id }) => id)).toEqual([f.research, f.spike]);
    expect(grand.groups).toEqual([
      {
        id: f.grand,
        name: "Delta Stream",
        status: "planned",
        archived: false,
        ancestorArchived: false,
        path: [],
      },
    ]);

    const first = valueOf(await backend.projects(admin, f.alpha, { limit: 2 }));
    expect(first.items.map(({ id }) => id)).toEqual([f.harden, f.launch]);
    expect(first.nextCursor).not.toBeNull();
    const second = valueOf(
      await backend.projects(admin, f.alpha, { limit: 2, cursor: first.nextCursor! }),
    );
    expect(second.items.map(({ id }) => id)).toEqual([f.research, f.spike]);
    expect(second.nextCursor).toBeNull();
    expect(
      await backend.projects(admin, f.alpha, { scope: "direct", cursor: first.nextCursor! }),
    ).toEqual(failed(400, "The cursor is invalid for these filters."));
    expect(await backend.projects(admin, f.grand, { cursor: first.nextCursor! })).toEqual(
      failed(400, "The cursor is invalid for these filters."),
    );
  });

  test("lists an inactive lead's project and an archived branch's project, but not archived projects", async () => {
    const backend = getBackend();
    const f = backend.fixture;
    const admin = await backend.member(f.admin);
    const bravo = valueOf(await backend.projects(admin, f.bravo));
    expect(bravo.items).toEqual([
      expect.objectContaining({
        id: f.bravoPlan,
        leadName: "Cleo Captain",
        leadAvailable: false,
      }),
    ]);
    expect(bravo.groups.map(({ id }) => id)).toEqual([f.bravo]);

    const archived = valueOf(await backend.projects(admin, f.archivedRoot));
    expect(archived.items.map(({ id }) => id)).toEqual([f.echo]);
    expect(archived.totalCount).toBe(1);
    expect(archived.directCount).toBe(0);
    expect(archived.groups).toEqual([
      {
        id: f.archivedChild,
        name: "Foxtrot Archived Track",
        status: "active",
        archived: false,
        ancestorArchived: true,
        path: [],
      },
    ]);

    const everyProject = valueOf(await backend.projects(admin, f.alpha));
    expect(everyProject.items.map(({ id }) => id)).not.toContain(f.old);
  });
}

describe("the SQLite initiative read store", () => {
  let backend: Backend | undefined;
  let path: string | undefined;
  beforeAll(async () => {
    ({ backend, path } = await openSqliteBackend());
  });
  afterAll(async () => {
    await backend?.close();
  });

  defineScenarios(() => backend!);

  test("decodes all organisation project settings before initiative and archival filtering", async () => {
    const f = backend!.fixture;
    const admin = await backend!.member(f.admin);
    const writer = new SqliteFile(path!);
    const original = writer
      .query<{ cycle_settings: string }, [string]>(
        "SELECT cycle_settings FROM projects WHERE id = ?",
      )
      .get(f.old)!.cycle_settings;
    try {
      writer.run("UPDATE projects SET cycle_settings = ? WHERE id = ?", [
        JSON.stringify({
          enabled: true,
          lengthWeeks: 3,
          startDay: "not-a-day",
          cyclesAhead: 4,
          carryOver: false,
        }),
        f.old,
      ]);
      // This archived project belongs to a different branch, but its invalid codec still dies.
      await expect(backend!.projects(admin, f.bravo)).rejects.toThrow(
        'Expected "monday" | "tuesday" | "wednesday" | "thursday" | "friday" | "saturday" | "sunday"\n  at ["startDay"]',
      );
      const foreign = await backend!.member(f.foreignUser);
      expect(
        valueOf(await backend!.projects(foreign, f.foreignProgramme)).items.map(({ id }) => id),
      ).toEqual([f.foreignPlan]);
    } finally {
      writer.run("UPDATE projects SET cycle_settings = ? WHERE id = ?", [original, f.old]);
      writer.close();
    }
  });

  test("sorts mixed-case membership names bytewise, as on the pinned PostgreSQL image", async () => {
    const fixture = backend!.fixture;
    const writer = new SqliteFile(path!);
    try {
      writer.run("UPDATE initiatives SET name = 'aardvark track' WHERE id = ?", [fixture.aardvark]);
      const agent = await backend!.member(fixture.ada);
      const items = valueOf(await backend!.memberInitiatives(agent)).items;
      expect(items.map(({ id }) => id)).toEqual([
        fixture.alpha,
        fixture.child,
        fixture.grand,
        fixture.aardvark,
      ]);
    } finally {
      writer.run("UPDATE initiatives SET name = 'Aardvark Track' WHERE id = ?", [fixture.aardvark]);
      writer.close();
    }
  });

  test("reads the last committed snapshot while a writer holds its transaction", async () => {
    const writer = new SqliteFile(path!);
    try {
      writer.run("PRAGMA busy_timeout = 100");
      writer.run("BEGIN IMMEDIATE");
      writer.run("UPDATE initiatives SET name = 'Uncommitted' WHERE id = ?", [ids.alpha]);
      writer.run("UPDATE projects SET name = 'Uncommitted project' WHERE id = ?", [ids.launch]);
      writer.run(
        "INSERT INTO initiative_memberships (organisation_id, initiative_id, user_id) VALUES (?, ?, ?)",
        [backend!.fixture.org, ids.bravo, ids.owner],
      );

      const owner = await backend!.member(ids.owner);
      expect(valueOf(await backend!.memberInitiatives(owner)).items.map(({ id }) => id)).toEqual([
        ids.child,
      ]);
      const admin = await backend!.member(ids.admin);
      expect(valueOf(await backend!.detail(admin, ids.alpha)).name).toBe("Alpha Programme");
      expect(
        valueOf(await backend!.projects(admin, ids.alpha, { scope: "direct" })).items.map(
          ({ name }) => name,
        ),
      ).toEqual(["Alpha Launch"]);
    } finally {
      writer.run("ROLLBACK");
      writer.close();
    }
  });

  // Both stores share this rule, so one of them is enough.
  test("leaves the shell's directory out where one page cannot hold every initiative", async () => {
    const { foreignUser, otherOrg } = backend!.fixture;
    const admin = await backend!.member(foreignUser);
    const writer = new SqliteFile(path!);
    const add = (count: number) => {
      for (let index = 0; index < count; index += 1)
        writer.run(
          "INSERT INTO initiatives (id, organisation_id, name, owner_id) VALUES (?, ?, 'Filler', ?)",
          [crypto.randomUUID(), otherOrg, foreignUser],
        );
    };
    try {
      writer.run("BEGIN");
      add(199);
      writer.run("COMMIT");
      const full = valueOf(await backend!.shell(admin));
      expect("directory" in full && full.directory.items).toHaveLength(200);
      add(1);
      expect(valueOf(await backend!.shell(admin))).not.toHaveProperty("directory");
    } finally {
      writer.run("DELETE FROM initiatives WHERE name = 'Filler'");
      writer.close();
    }
  });
});

describe.skipIf(!testDatabase)("the PostgreSQL initiative read store", () => {
  let backend: Backend | undefined;
  beforeAll(async () => {
    ({ backend } = await openPostgresBackend());
  });
  afterAll(async () => {
    await backend?.close();
  });

  defineScenarios(() => backend!);
});
