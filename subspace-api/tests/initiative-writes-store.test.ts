import { agentNameValues } from "../src/db/sqlite-agent-name";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { Effect, Exit, Result } from "effect";
import { Database, databaseLayer } from "../src/db";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import * as postgres from "../src/schema";
import type {
  InitiativeEdits,
  InitiativeWriteStore,
} from "../src/stores/initiative-writes/contract";
import {
  assignFleetWith,
  createInitiativeWith,
  updateChannelsWith,
  updateInitiativeWith,
} from "../src/stores/initiative-writes/policy";
import { initiativeWritesPostgres } from "../src/stores/initiative-writes/postgres";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { initiativeWritesSqlite } from "../src/stores/initiative-writes/sqlite";
import { foreignFleetReparentDetail } from "../src/stores/fleet-ownership/policy";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

// One write surface, two native stores. Every scenario runs against a migrated SQLite file and a
// fresh migrated PostgreSQL database holding the same organisations, fleets, users and initiatives.

type PgDb = (typeof Database)["Service"];
type CreatePayload = Parameters<typeof createInitiativeWith>[2];
type UpdatePayload = Parameters<typeof updateInitiativeWith>[3];
type ChannelPayload = Parameters<typeof updateChannelsWith>[3];

const uuid = (n: number) =>
  `00000000-0000-4000-8000-${(0xd00000 + n).toString(16).padStart(12, "0")}`;

const ids = {
  org: uuid(1),
  foreignOrg: uuid(2),
  alphaFleet: uuid(10),
  bravoFleet: uuid(11),
  foreignFleet: uuid(12),
  admin: uuid(20),
  owner: uuid(21),
  member: uuid(22),
  inactive: uuid(23),
  ada: uuid(24),
  foreignAdmin: uuid(25),
  root: uuid(30),
  child: uuid(31),
  grand: uuid(32),
  deep: uuid(33),
  bravo: uuid(34),
  delta: uuid(35),
  echo: uuid(36),
  archivedRoot: uuid(37),
  archivedChild: uuid(38),
  completedRoot: uuid(39),
  foreignProgramme: uuid(40),
};

const stamp = new Date("2026-01-05T09:00:00.000Z");

const seedRows = () => ({
  organisations: [
    { id: ids.org, provider: "dev", externalId: "initiative-writes" },
    { id: ids.foreignOrg, provider: "dev", externalId: "initiative-writes-foreign" },
  ] satisfies (typeof postgres.organisations.$inferInsert)[],
  fleets: [
    { id: ids.alphaFleet, organisationId: ids.org, slug: "alpha", name: "Alpha fleet", version: 1 },
    { id: ids.bravoFleet, organisationId: ids.org, slug: "bravo", name: "Bravo fleet", version: 1 },
    {
      id: ids.foreignFleet,
      organisationId: ids.foreignOrg,
      slug: "foreign",
      name: "Foreign fleet",
      version: 1,
    },
  ] satisfies (typeof postgres.fleets.$inferInsert)[],
  users: [
    {
      id: ids.admin,
      organisationId: ids.org,
      subject: "admin@example.com",
      displayName: "Avery Admin",
      role: "admin",
    },
    {
      id: ids.owner,
      organisationId: ids.org,
      subject: "owner@example.com",
      displayName: "Bea Owner",
    },
    {
      id: ids.member,
      organisationId: ids.org,
      subject: "member@example.com",
      displayName: "Mia Member",
    },
    {
      id: ids.inactive,
      organisationId: ids.org,
      subject: "inactive@example.com",
      displayName: "Ivy Inactive",
      active: false,
    },
    {
      id: ids.ada,
      organisationId: ids.org,
      subject: "ada@example.com",
      ...agentNameValues({ name: "Ada Captain" }),
      agentRank: "captain",
      agentFleet: "alpha",
      agentFleetId: ids.alphaFleet,
      agentIrcNick: "ada",
      agentModel: "example-model",
      username: "ada",
      registeredById: ids.admin,
    },
    {
      id: ids.foreignAdmin,
      organisationId: ids.foreignOrg,
      subject: "foreign@example.com",
      displayName: "Fay Foreign",
      role: "admin",
    },
  ] satisfies (typeof postgres.users.$inferInsert)[],
  initiatives: [
    {
      id: ids.root,
      organisationId: ids.org,
      name: "Alpha Programme",
      ownerId: ids.admin,
      fleetId: ids.alphaFleet,
      status: "active",
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: ids.child,
      organisationId: ids.org,
      name: "Charlie Track",
      ownerId: ids.owner,
      parentId: ids.root,
      status: "active",
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: ids.grand,
      organisationId: ids.org,
      name: "Delta Stream",
      ownerId: ids.admin,
      parentId: ids.child,
      status: "planned",
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: ids.deep,
      organisationId: ids.org,
      name: "Echo Depth",
      ownerId: ids.admin,
      parentId: ids.grand,
      status: "active",
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: ids.bravo,
      organisationId: ids.org,
      name: "Bravo Programme",
      ownerId: ids.admin,
      fleetId: ids.bravoFleet,
      status: "planned",
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: ids.delta,
      organisationId: ids.org,
      name: "Foxtrot Solo",
      ownerId: ids.ada,
      status: "planned",
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: ids.echo,
      organisationId: ids.org,
      name: "Golf Bravo Branch",
      ownerId: ids.ada,
      fleetId: ids.bravoFleet,
      status: "planned",
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: ids.archivedRoot,
      organisationId: ids.org,
      name: "Hotel Archive",
      ownerId: ids.admin,
      status: "canceled",
      archived: true,
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: ids.archivedChild,
      organisationId: ids.org,
      name: "India Track",
      ownerId: ids.owner,
      parentId: ids.archivedRoot,
      status: "active",
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: ids.completedRoot,
      organisationId: ids.org,
      name: "Juliet Complete",
      ownerId: ids.admin,
      status: "completed",
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: ids.foreignProgramme,
      organisationId: ids.foreignOrg,
      name: "Foreign Programme",
      ownerId: ids.foreignAdmin,
      fleetId: ids.foreignFleet,
      status: "active",
      createdAt: stamp,
      updatedAt: stamp,
    },
  ] satisfies (typeof postgres.initiatives.$inferInsert)[],
  memberships: [
    { organisationId: ids.org, initiativeId: ids.child, userId: ids.owner },
    { organisationId: ids.org, initiativeId: ids.bravo, userId: ids.admin },
    {
      organisationId: ids.foreignOrg,
      initiativeId: ids.foreignProgramme,
      userId: ids.foreignAdmin,
    },
  ] satisfies (typeof postgres.initiativeMemberships.$inferInsert)[],
});

function seedPostgres(db: PgDb) {
  return Effect.gen(function* () {
    const rows = seedRows();
    yield* db.insert(postgres.organisations).values(rows.organisations);
    yield* db.insert(postgres.fleets).values(rows.fleets);
    yield* db.insert(postgres.users).values(rows.users);
    yield* db.insert(postgres.initiatives).values(rows.initiatives);
    yield* db.insert(postgres.initiativeMemberships).values(rows.memberships);
  });
}

function seedSqlite(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const rows = seedRows();
    yield* db.insert(sqlite.organisations).values(rows.organisations);
    yield* db.insert(sqlite.fleets).values(rows.fleets);
    yield* db.insert(sqlite.users).values(rows.users);
    yield* db.insert(sqlite.initiatives).values(rows.initiatives);
    yield* db.insert(sqlite.initiativeMemberships).values(rows.memberships);
  });
}

type Stored = {
  readonly name: string;
  readonly ownerId: string;
  readonly version: number;
  readonly parentId: string | null;
  readonly fleetId: string | null;
  readonly channels: string;
  readonly archived: boolean;
};

type Backend = {
  readonly store: InitiativeWriteStore;
  readonly rival: InitiativeWriteStore;
  readonly setup: () => Effect.Effect<void, unknown>;
  readonly member: (id: string) => Effect.Effect<Member, unknown>;
  readonly row: (id: string) => Effect.Effect<Stored | undefined, unknown>;
  readonly memberIds: (initiativeId: string) => Effect.Effect<string[], unknown>;
  readonly counts: () => Effect.Effect<
    { readonly initiatives: number; readonly memberships: number },
    unknown
  >;
  readonly integrity: () => Effect.Effect<readonly unknown[], unknown>;
};
type Harness = (use: (backend: Backend) => Effect.Effect<void, unknown>) => Promise<void>;

function postgresBackend(db: PgDb): Backend {
  return {
    store: initiativeWritesPostgres(db),
    rival: initiativeWritesPostgres(db),
    setup: () => seedPostgres(db),
    member: (id) =>
      db
        .select()
        .from(postgres.users)
        .where(eq(postgres.users.id, id))
        .pipe(Effect.map(([row]) => row!)),
    row: (id) =>
      db
        .select({
          name: postgres.initiatives.name,
          ownerId: postgres.initiatives.ownerId,
          version: postgres.initiatives.version,
          parentId: postgres.initiatives.parentId,
          fleetId: postgres.initiatives.fleetId,
          channels: postgres.initiatives.channels,
          archived: postgres.initiatives.archived,
        })
        .from(postgres.initiatives)
        .where(eq(postgres.initiatives.id, id))
        .pipe(Effect.map(([row]) => row)),
    memberIds: (initiativeId) =>
      db
        .select({ userId: postgres.initiativeMemberships.userId })
        .from(postgres.initiativeMemberships)
        .where(eq(postgres.initiativeMemberships.initiativeId, initiativeId))
        .pipe(Effect.map((rows) => rows.map(({ userId }) => userId).sort())),
    counts: () =>
      Effect.gen(function* () {
        const initiatives = yield* db
          .select({ id: postgres.initiatives.id })
          .from(postgres.initiatives);
        const memberships = yield* db
          .select({ userId: postgres.initiativeMemberships.userId })
          .from(postgres.initiativeMemberships);
        return { initiatives: initiatives.length, memberships: memberships.length };
      }),
    integrity: () => Effect.succeed([]),
  };
}

const silent = () => Effect.void;

function sqliteBackend(db: SqliteDatabase, rival: SqliteDatabase): Backend {
  return {
    store: initiativeWritesSqlite(sqliteIssueActivity(db, silent)),
    rival: initiativeWritesSqlite(sqliteIssueActivity(rival, silent)),
    setup: () => seedSqlite(db),
    member: (id) =>
      db
        .select()
        .from(sqlite.users)
        .where(eq(sqlite.users.id, id))
        .pipe(Effect.map(([row]) => row!)),
    row: (id) =>
      db
        .select({
          name: sqlite.initiatives.name,
          ownerId: sqlite.initiatives.ownerId,
          version: sqlite.initiatives.version,
          parentId: sqlite.initiatives.parentId,
          fleetId: sqlite.initiatives.fleetId,
          channels: sqlite.initiatives.channels,
          archived: sqlite.initiatives.archived,
        })
        .from(sqlite.initiatives)
        .where(eq(sqlite.initiatives.id, id))
        .pipe(Effect.map(([row]) => row)),
    memberIds: (initiativeId) =>
      db
        .select({ userId: sqlite.initiativeMemberships.userId })
        .from(sqlite.initiativeMemberships)
        .where(eq(sqlite.initiativeMemberships.initiativeId, initiativeId))
        .pipe(Effect.map((rows) => rows.map(({ userId }) => userId).sort())),
    counts: () =>
      Effect.gen(function* () {
        const initiatives = yield* db
          .select({ id: sqlite.initiatives.id })
          .from(sqlite.initiatives);
        const memberships = yield* db
          .select({ userId: sqlite.initiativeMemberships.userId })
          .from(sqlite.initiativeMemberships);
        return { initiatives: initiatives.length, memberships: memberships.length };
      }),
    integrity: () => db.all(sql`pragma foreign_key_check`),
  };
}

const refusedWith =
  (expected: Record<string, unknown>) => (effect: Effect.Effect<unknown, unknown>) =>
    Effect.map(Effect.flip(effect), (error) => {
      expect(error).toMatchObject(expected);
    });

const fails = (effect: Effect.Effect<unknown, unknown>) =>
  Effect.map(Effect.exit(effect), Exit.isFailure);

const injected = () => new Error("injected after the writes");

// Replaces some of a store's edits, so a later step fails after the earlier writes have run.
const interrupted = (
  store: InitiativeWriteStore,
  patch: Partial<InitiativeEdits>,
): InitiativeWriteStore => ({
  transaction: (work, organisationId) =>
    store.transaction((tx) => work({ ...tx, ...patch }), organisationId),
});

function actions(backend: Backend) {
  const as = <A>(actor: string, work: (member: Member) => Effect.Effect<A, unknown>) =>
    Effect.flatMap(backend.member(actor), work);
  return {
    create: (actor: string, payload: CreatePayload) =>
      as(actor, (member) => createInitiativeWith(backend.store, member, payload)),
    update: (actor: string, id: string, payload: UpdatePayload) =>
      as(actor, (member) => updateInitiativeWith(backend.store, member, id, payload)),
    assign: (actor: string, id: string, fleetId: string | null) =>
      as(actor, (member) => assignFleetWith(backend.store, member, id, fleetId)),
    channels: (actor: string, id: string, payload: ChannelPayload) =>
      as(actor, (member) => updateChannelsWith(backend.store, member, id, payload)),
  };
}

const alphaProgramme = "Alpha Programme";
const parentRefused = "Select an available parent within the five-level hierarchy.";
const ownersRefused = "Owners and new memberships require active organisation members.";
const notFound = "Initiative not found.";

function cases(harness: Harness) {
  test("membership deltas retain defaults, reject conflicts and delete only the exact scope", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        yield* backend.store.transaction(
          (edits) =>
            edits.insertMemberships(ids.org.toUpperCase(), ids.child.toUpperCase(), [
              ids.admin.toUpperCase(),
              ids.member.toUpperCase(),
            ]),
          ids.org,
        );
        expect(
          yield* backend.store.transaction(
            (edits) => edits.memberships(ids.org, ids.child),
            ids.org,
          ),
        ).toEqual(
          expect.arrayContaining(
            [ids.admin, ids.member, ids.owner].map((userId) => ({
              userId,
              role: "contributor",
            })),
          ),
        );
        expect(
          yield* fails(
            backend.store.transaction(
              (edits) => edits.insertMemberships(ids.org, ids.child, [ids.ada, ids.member]),
              ids.org,
            ),
          ),
        ).toBe(true);
        expect(yield* backend.memberIds(ids.child)).toEqual(
          [ids.admin, ids.member, ids.owner].sort(),
        );
        yield* backend.store.transaction(
          (edits) => edits.deleteMemberships(ids.foreignOrg, ids.child, [ids.admin]),
          ids.foreignOrg,
        );
        expect(yield* backend.memberIds(ids.child)).toEqual(
          [ids.admin, ids.member, ids.owner].sort(),
        );
        yield* backend.store.transaction(
          (edits) =>
            edits.deleteMemberships(ids.org.toUpperCase(), ids.child.toUpperCase(), [
              ids.admin.toUpperCase(),
              ids.member.toUpperCase(),
            ]),
          ids.org,
        );
        expect(yield* backend.memberIds(ids.child)).toEqual([ids.owner]);
        expect(yield* backend.memberIds(ids.bravo)).toEqual([ids.admin]);
        expect(yield* backend.memberIds(ids.foreignProgramme)).toEqual([ids.foreignAdmin]);
      }),
    ));

  test("creates an initiative for an administrator, with its channels and members", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const created = yield* actions(backend).create(ids.admin, {
          name: "Gamma Programme",
          ownerId: ids.owner,
          channelConfiguration: { channels: "#gamma", memberUserIds: [ids.member, ids.owner] },
        });
        expect(created).toMatchObject({
          name: "Gamma Programme",
          channels: "#gamma",
          ownerId: ids.owner,
          parentId: null,
          level: 1,
          status: "planned",
          version: 1,
          fleetId: null,
          archived: false,
        });
        expect(yield* backend.memberIds(created.id)).toEqual([ids.member, ids.owner].sort());
        expect(yield* backend.row(created.id)).toMatchObject({
          name: "Gamma Programme",
          channels: "#gamma",
          version: 1,
        });
      }),
    ));

  test("refuses creations by anyone but a human administrator, and invalid owners, members and parents", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const api = actions(backend);
        const before = yield* backend.counts();
        const payload = { name: "Refused", ownerId: ids.owner };
        yield* refusedWith({
          status: 403,
          detail: "Initiative creation requires a human Subspace administrator.",
        })(api.create(ids.owner, payload));
        yield* refusedWith({
          status: 403,
          detail: "Initiative creation requires a human Subspace administrator.",
        })(api.create(ids.ada, payload));
        yield* refusedWith({ status: 400, detail: ownersRefused })(
          api.create(ids.admin, { name: "Refused", ownerId: ids.inactive }),
        );
        yield* refusedWith({ status: 400, detail: ownersRefused })(
          api.create(ids.admin, { name: "Refused", ownerId: ids.foreignAdmin }),
        );
        yield* refusedWith({ status: 400, detail: ownersRefused })(
          api.create(ids.admin, {
            name: "Refused",
            ownerId: ids.owner,
            channelConfiguration: { memberUserIds: [ids.foreignAdmin] },
          }),
        );
        for (const parentId of [
          ids.foreignProgramme,
          ids.archivedRoot,
          ids.archivedChild,
          ids.completedRoot,
          uuid(99),
        ])
          yield* refusedWith({ status: 400, detail: parentRefused })(
            api.create(ids.admin, { name: "Refused", ownerId: ids.owner, parentId }),
          );
        expect(yield* backend.counts()).toEqual(before);
      }),
    ));

  test("caps the hierarchy at five levels when creating under a deep branch", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const api = actions(backend);
        const fifth = yield* api.create(ids.admin, {
          name: "Level five",
          ownerId: ids.owner,
          parentId: ids.deep,
        });
        expect(fifth).toMatchObject({ level: 5, parentId: ids.deep });
        yield* refusedWith({ status: 400, detail: parentRefused })(
          api.create(ids.admin, { name: "Level six", ownerId: ids.owner, parentId: fifth.id }),
        );
      }),
    ));

  test("edits fields for an owner or an administrator, and bumps the version on each change", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const api = actions(backend);
        expect(
          yield* api.update(ids.admin, ids.child, { version: 1, description: "Revised" }),
        ).toMatchObject({ version: 2, description: "Revised" });
        expect(
          yield* api.update(ids.owner, ids.child, { version: 2, name: "Charlie Revised" }),
        ).toMatchObject({ name: "Charlie Revised", version: 3, ownerId: ids.owner });
        yield* refusedWith({
          status: 403,
          detail: "Initiative changes require the initiative owner or an organisation admin.",
        })(api.update(ids.member, ids.child, { version: 3, name: "Nope" }));
        expect(yield* backend.row(ids.child)).toMatchObject({
          name: "Charlie Revised",
          version: 3,
        });
      }),
    ));

  test("only one of two competing writes at the same version lands", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const api = actions(backend);
        const admin = yield* backend.member(ids.admin);
        const results = yield* Effect.all(
          [
            updateInitiativeWith(backend.store, admin, ids.child, {
              version: 1,
              name: "First",
            }).pipe(Effect.result),
            updateInitiativeWith(backend.rival, admin, ids.child, {
              version: 1,
              name: "Second",
            }).pipe(Effect.result),
          ],
          { concurrency: "unbounded" },
        );
        const [winner] = results.filter(Result.isSuccess);
        const [loser] = results.filter(Result.isFailure);
        expect(winner?.success).toMatchObject({ version: 2 });
        expect(loser?.failure).toMatchObject({
          status: 409,
          detail: "The initiative version is stale.",
          currentVersion: 2,
        });
        expect(yield* backend.row(ids.child)).toMatchObject({
          name: winner?.success.name,
          version: 2,
        });
        yield* refusedWith({ status: 400, detail: "Supply an initiative field to update." })(
          api.update(ids.admin, ids.child, { version: 2 }),
        );
        yield* refusedWith({ status: 404, detail: notFound })(
          api.update(ids.admin, uuid(99), { version: 1, name: "Missing" }),
        );
      }),
    ));

  test("keeps owners to active members of the organisation", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const api = actions(backend);
        const owner = "The owner must be an active organisation member.";
        yield* refusedWith({ status: 400, detail: owner })(
          api.update(ids.admin, ids.child, { version: 1, ownerId: ids.inactive }),
        );
        yield* refusedWith({ status: 400, detail: owner })(
          api.update(ids.admin, ids.child, { version: 1, ownerId: ids.foreignAdmin }),
        );
        expect(
          yield* api.update(ids.admin, ids.child, { version: 1, ownerId: ids.member }),
        ).toMatchObject({ ownerId: ids.member, version: 2 });
      }),
    ));

  test("moves an initiative within the hierarchy, refusing cycles, archived, foreign and too deep parents", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const api = actions(backend);
        yield* refusedWith({ status: 400, detail: parentRefused })(
          api.update(ids.admin, ids.child, { version: 1, parentId: ids.child }),
        );
        yield* refusedWith({ status: 400, detail: parentRefused })(
          api.update(ids.admin, ids.root, { version: 1, parentId: ids.deep }),
        );
        yield* refusedWith({ status: 400, detail: parentRefused })(
          api.update(ids.admin, ids.child, { version: 1, parentId: ids.archivedRoot }),
        );
        yield* refusedWith({ status: 400, detail: parentRefused })(
          api.update(ids.admin, ids.child, { version: 1, parentId: ids.foreignProgramme }),
        );
        const fifth = yield* api.create(ids.admin, {
          name: "Level five",
          ownerId: ids.owner,
          parentId: ids.deep,
        });
        yield* refusedWith({ status: 400, detail: parentRefused })(
          api.update(ids.admin, ids.delta, { version: 1, parentId: fifth.id }),
        );
        expect(
          yield* api.update(ids.admin, ids.bravo, { version: 1, parentId: ids.deep }),
        ).toMatchObject({ parentId: ids.deep, level: 5 });
        expect(
          yield* api.update(ids.admin, ids.child, { version: 1, parentId: null }),
        ).toMatchObject({ parentId: null, level: 1, path: [], version: 2 });
        expect(yield* backend.row(ids.child)).toMatchObject({ parentId: null, version: 2 });
      }),
    ));

  test("refuses edits to an archived branch, and to an archived root without unarchiving it", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const api = actions(backend);
        const archived = { status: 409, detail: "Unarchive the initiative branch before editing." };
        yield* refusedWith(archived)(
          api.update(ids.admin, ids.archivedChild, { version: 1, name: "X" }),
        );
        yield* refusedWith(archived)(
          api.update(ids.admin, ids.archivedRoot, { version: 1, name: "X" }),
        );
        expect(
          yield* api.update(ids.admin, ids.archivedRoot, { version: 1, archived: false }),
        ).toMatchObject({ archived: false, version: 2 });
      }),
    ));

  test("lets a captain move only its own fleet's branches, and refuses other fleets'", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const api = actions(backend);
        yield* refusedWith({ status: 403, detail: foreignFleetReparentDetail })(
          api.update(ids.ada, ids.delta, { version: 1, parentId: ids.bravo }),
        );
        yield* refusedWith({ status: 403, detail: foreignFleetReparentDetail })(
          api.update(ids.ada, ids.echo, { version: 1, parentId: ids.root }),
        );
        expect(
          yield* api.update(ids.ada, ids.delta, { version: 1, parentId: ids.root }),
        ).toMatchObject({ parentId: ids.root, level: 2, version: 2 });
        yield* refusedWith({
          status: 403,
          detail: "Initiative changes require the initiative owner or an organisation admin.",
        })(api.update(ids.ada, ids.bravo, { version: 1, name: "Nope" }));
      }),
    ));

  test("sets and clears an initiative's fleet for an administrator, refusing foreign fleets and archived branches", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const api = actions(backend);
        expect(yield* api.assign(ids.admin, ids.child, ids.bravoFleet)).toMatchObject({
          fleetId: ids.bravoFleet,
          fleet: expect.objectContaining({ id: ids.bravoFleet }),
          version: 2,
        });
        expect(yield* api.assign(ids.admin, ids.child, ids.bravoFleet)).toMatchObject({
          version: 2,
        });
        // SQL matches the fleet by UUID regardless of case, but the JavaScript comparison is exact, so
        // a differently cased ID still writes: the stored value is canonical and the version moves.
        expect(yield* api.assign(ids.admin, ids.child, ids.bravoFleet.toUpperCase())).toMatchObject(
          { fleetId: ids.bravoFleet, version: 3 },
        );
        yield* refusedWith({ status: 404, detail: "Fleet not found." })(
          api.assign(ids.admin, ids.child, ids.foreignFleet),
        );
        yield* refusedWith({ status: 404, detail: "Fleet not found." })(
          api.assign(ids.admin, ids.child, uuid(99)),
        );
        yield* refusedWith({
          status: 409,
          detail: "Unarchive the initiative branch before editing.",
        })(api.assign(ids.admin, ids.archivedChild, ids.bravoFleet));
        yield* refusedWith({
          status: 403,
          detail: "Fleet assignment requires organisation admin access.",
        })(api.assign(ids.owner, ids.child, null));
        yield* refusedWith({ status: 404, detail: notFound })(
          api.assign(ids.admin, uuid(99), null),
        );
        expect(yield* api.assign(ids.admin, ids.child, null)).toMatchObject({
          fleetId: null,
          fleet: null,
          version: 4,
        });
      }),
    ));

  test("changes channels and members under the version, refusing stale, inactive and conflicting changes", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const api = actions(backend);
        const members = [ids.member, ids.owner].sort();
        expect(
          yield* api.channels(ids.admin, ids.child, {
            version: 1,
            channels: "#child",
            addMemberUserIds: [ids.member],
          }),
        ).toEqual({ id: ids.child, channels: "#child", version: 2, memberUserIds: members });
        // Adding a current member changes nothing, so the version stays where it was.
        expect(
          yield* api.channels(ids.admin, ids.child, { version: 2, addMemberUserIds: [ids.member] }),
        ).toEqual({ id: ids.child, channels: "#child", version: 2, memberUserIds: members });
        expect(
          yield* api.channels(ids.admin, ids.child, {
            version: 2,
            removeMemberUserIds: [ids.owner],
          }),
        ).toEqual({ id: ids.child, channels: "#child", version: 3, memberUserIds: [ids.member] });
        expect(
          yield* api.channels(ids.admin, ids.child, { version: 3, removeMemberUserIds: [ids.ada] }),
        ).toMatchObject({ version: 3, memberUserIds: [ids.member] });
        expect(yield* backend.memberIds(ids.child)).toEqual([ids.member]);

        yield* refusedWith({
          status: 409,
          detail: "The initiative version is stale.",
          currentVersion: 3,
        })(api.channels(ids.admin, ids.child, { version: 2, channels: "#stale" }));
        yield* refusedWith({ status: 400, detail: "Supply channel text or a membership change." })(
          api.channels(ids.admin, ids.child, { version: 3 }),
        );
        yield* refusedWith({
          status: 400,
          detail: "A user cannot be added and removed in the same request.",
        })(
          api.channels(ids.admin, ids.child, {
            version: 3,
            addMemberUserIds: [ids.owner],
            removeMemberUserIds: [ids.owner],
          }),
        );
        const added = "New memberships require active organisation members.";
        yield* refusedWith({ status: 400, detail: added })(
          api.channels(ids.admin, ids.child, { version: 3, addMemberUserIds: [ids.inactive] }),
        );
        yield* refusedWith({ status: 400, detail: added })(
          api.channels(ids.admin, ids.child, { version: 3, addMemberUserIds: [ids.foreignAdmin] }),
        );
        yield* refusedWith({
          status: 403,
          detail: "Channel configuration requires organisation admin access.",
        })(api.channels(ids.owner, ids.child, { version: 3, channels: "#owner" }));
        yield* refusedWith({
          status: 409,
          detail: "Unarchive the initiative branch before editing.",
        })(api.channels(ids.admin, ids.archivedChild, { version: 1, channels: "#archived" }));
        yield* refusedWith({ status: 404, detail: notFound })(
          api.channels(ids.admin, uuid(99), { version: 1, channels: "#none" }),
        );
        expect(yield* backend.row(ids.child)).toMatchObject({ channels: "#child", version: 3 });
      }),
    ));

  test("keeps every write inside its own organisation", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const api = actions(backend);
        const before = yield* backend.counts();
        yield* refusedWith({ status: 404, detail: notFound })(
          api.update(ids.foreignAdmin, ids.root, { version: 1, name: "Foreign" }),
        );
        yield* refusedWith({ status: 404, detail: notFound })(
          api.assign(ids.foreignAdmin, ids.root, ids.foreignFleet),
        );
        yield* refusedWith({ status: 404, detail: notFound })(
          api.channels(ids.foreignAdmin, ids.root, { version: 1, channels: "#foreign" }),
        );
        yield* refusedWith({ status: 404, detail: "Fleet not found." })(
          api.assign(ids.admin, ids.root, ids.foreignFleet),
        );
        yield* refusedWith({ status: 400, detail: parentRefused })(
          api.create(ids.foreignAdmin, {
            name: "Foreign",
            ownerId: ids.foreignAdmin,
            parentId: ids.root,
          }),
        );
        yield* refusedWith({
          status: 400,
          detail: "The owner must be an active organisation member.",
        })(api.update(ids.admin, ids.child, { version: 1, ownerId: ids.foreignAdmin }));
        yield* refusedWith({ status: 400, detail: parentRefused })(
          api.update(ids.admin, ids.child, { version: 1, parentId: ids.foreignProgramme }),
        );
        expect(yield* backend.counts()).toEqual(before);
        expect(yield* backend.row(ids.root)).toMatchObject({
          name: alphaProgramme,
          version: 1,
          fleetId: ids.alphaFleet,
        });
        expect(yield* backend.row(ids.foreignProgramme)).toMatchObject({
          name: "Foreign Programme",
          version: 1,
        });
        expect(yield* backend.integrity()).toEqual([]);
      }),
    ));

  test("rolls back every write when a later step fails, and leaves the versions unchanged", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const admin = yield* backend.member(ids.admin);
        const before = yield* backend.counts();
        const dies = () => Effect.die(injected());

        expect(
          yield* fails(
            createInitiativeWith(interrupted(backend.store, { read: dies }), admin, {
              name: "Rolled back",
              ownerId: ids.owner,
              channelConfiguration: { memberUserIds: [ids.member] },
            }),
          ),
        ).toBe(true);
        expect(yield* backend.counts()).toEqual(before);

        const members = yield* backend.memberIds(ids.child);
        expect(
          yield* fails(
            updateChannelsWith(
              interrupted(backend.store, { updateInitiative: dies }),
              admin,
              ids.child,
              {
                version: 1,
                channels: "#lost",
                addMemberUserIds: [ids.member],
                removeMemberUserIds: [ids.owner],
              },
            ),
          ),
        ).toBe(true);
        expect(yield* backend.memberIds(ids.child)).toEqual(members);

        expect(
          yield* fails(
            updateInitiativeWith(interrupted(backend.store, { read: dies }), admin, ids.child, {
              version: 1,
              name: "Lost",
            }),
          ),
        ).toBe(true);
        expect(
          yield* fails(
            assignFleetWith(
              interrupted(backend.store, { read: dies }),
              admin,
              ids.child,
              ids.bravoFleet,
            ),
          ),
        ).toBe(true);
        expect(yield* backend.row(ids.child)).toMatchObject({
          name: "Charlie Track",
          channels: "",
          version: 1,
          fleetId: null,
        });
        expect(yield* backend.integrity()).toEqual([]);

        expect(
          yield* actions(backend).update(ids.admin, ids.child, {
            version: 1,
            name: "Charlie Track",
          }),
        ).toMatchObject({ version: 2 });
      }),
    ));
}

describe("SQLite initiative writes", () => {
  cases((use) =>
    withSqlite((db, path) =>
      Effect.flatMap(openSqlite(path), (rival) => use(sqliteBackend(db, rival))),
    ),
  );
});

describe("SQLite initiative write access events", () => {
  const accessEvent = JSON.stringify({ organisationId: ids.org, accessChanged: true });
  const memberOf = (db: SqliteDatabase, id: string) =>
    db
      .select()
      .from(sqlite.users)
      .where(eq(sqlite.users.id, id))
      .pipe(Effect.map(([row]) => row!));
  const memberIdsOf = (db: SqliteDatabase, initiativeId: string) =>
    db
      .select({ userId: sqlite.initiativeMemberships.userId })
      .from(sqlite.initiativeMemberships)
      .where(eq(sqlite.initiativeMemberships.initiativeId, initiativeId))
      .pipe(Effect.map((rows) => rows.map(({ userId }) => userId).sort()));

  test("announces an access change only for committed writes that move membership or scope", () =>
    withSqlite((db) => {
      const published: string[] = [];
      const publish = (payload: string) =>
        Effect.sync(() => {
          published.push(payload);
        });
      const store = initiativeWritesSqlite(sqliteIssueActivity(db, publish));
      const drain = () => published.splice(0);
      return Effect.gen(function* () {
        yield* seedSqlite(db);
        const admin = yield* memberOf(db, ids.admin);
        const dies = () => Effect.die(injected());

        yield* createInitiativeWith(store, admin, {
          name: "Gamma Programme",
          ownerId: ids.owner,
          channelConfiguration: { memberUserIds: [ids.member] },
        });
        expect(drain()).toEqual([accessEvent, accessEvent]);

        yield* updateInitiativeWith(store, admin, ids.child, {
          version: 1,
          name: "Charlie Revised",
        });
        expect(drain()).toEqual([]);

        yield* updateInitiativeWith(store, admin, ids.child, { version: 2, ownerId: ids.member });
        expect(drain()).toEqual([accessEvent]);

        yield* updateChannelsWith(store, admin, ids.child, { version: 3, channels: "#child" });
        expect(drain()).toEqual([]);

        yield* updateChannelsWith(store, admin, ids.child, {
          version: 4,
          addMemberUserIds: [ids.member],
        });
        expect(drain()).toEqual([accessEvent]);

        expect(
          yield* fails(
            updateChannelsWith(interrupted(store, { audit: dies }), admin, ids.child, {
              version: 5,
              removeMemberUserIds: [ids.member],
            }),
          ),
        ).toBe(true);
        expect(drain()).toEqual([]);
        expect(yield* memberIdsOf(db, ids.child)).toEqual([ids.owner, ids.member].sort());

        yield* updateChannelsWith(store, admin, ids.child, {
          version: 5,
          removeMemberUserIds: [ids.member],
        });
        expect(drain()).toEqual([accessEvent]);

        yield* assignFleetWith(store, admin, ids.child, ids.bravoFleet);
        expect(drain()).toEqual([accessEvent]);
        yield* assignFleetWith(store, admin, ids.child, ids.bravoFleet);
        expect(drain()).toEqual([]);

        yield* Effect.flip(
          updateInitiativeWith(store, admin, ids.child, { version: 1, name: "Stale" }),
        );
        expect(drain()).toEqual([]);
        yield* Effect.flip(
          createInitiativeWith(store, yield* memberOf(db, ids.owner), {
            name: "Refused",
            ownerId: ids.owner,
          }),
        );
        expect(drain()).toEqual([]);
      });
    }));
});

describe("SQLite initiative write audit, scope and late actor checks", () => {
  const actionsOf = (db: SqliteDatabase, entityId: string) =>
    db
      .select({ action: sqlite.auditLogs.action })
      .from(sqlite.auditLogs)
      .where(eq(sqlite.auditLogs.entityId, entityId))
      .pipe(Effect.map((rows) => rows.map(({ action }) => action).sort()));
  const memberOf = (db: SqliteDatabase, id: string) =>
    db
      .select()
      .from(sqlite.users)
      .where(eq(sqlite.users.id, id))
      .pipe(Effect.map(([row]) => row!));

  test("rechecks the stored administrator under the lock and refuses one demoted since sign-in", () =>
    withSqlite((db) =>
      Effect.gen(function* () {
        yield* seedSqlite(db);
        const store = initiativeWritesSqlite(sqliteIssueActivity(db, silent));
        const admin = yield* memberOf(db, ids.admin);
        yield* db
          .update(sqlite.users)
          .set({ role: "member" })
          .where(eq(sqlite.users.id, ids.admin));
        yield* refusedWith({
          status: 403,
          detail: "Initiative membership requires a human administrator.",
        })(createInitiativeWith(store, admin, { name: "Stale", ownerId: ids.owner }));
        yield* refusedWith({
          status: 403,
          detail: "Initiative membership requires a human administrator.",
        })(updateChannelsWith(store, admin, ids.child, { version: 1, channels: "#stale" }));
      }),
    ));

  test("records one audit row per membership and owner change, in the same transaction", () =>
    withSqlite((db) =>
      Effect.gen(function* () {
        yield* seedSqlite(db);
        const store = initiativeWritesSqlite(sqliteIssueActivity(db, silent));
        const admin = yield* memberOf(db, ids.admin);
        const created = yield* createInitiativeWith(store, admin, {
          name: "Audited Programme",
          ownerId: ids.owner,
          channelConfiguration: { memberUserIds: [ids.member] },
        });
        expect(yield* actionsOf(db, created.id)).toEqual(["initiative.memberAdded"]);
        yield* updateInitiativeWith(store, admin, created.id, {
          version: created.version,
          ownerId: ids.member,
        });
        expect(yield* actionsOf(db, created.id)).toEqual([
          "initiative.memberAdded",
          "initiative.ownerChanged",
        ]);
      }),
    ));

  test("scopes writes to granted initiatives, and to human administrators in scoped mode", () =>
    withSqlite((db) =>
      Effect.gen(function* () {
        yield* seedSqlite(db);
        yield* db
          .update(sqlite.organisations)
          .set({ initiativeAccessMode: "scoped" })
          .where(eq(sqlite.organisations.id, ids.org));
        const store = initiativeWritesSqlite(sqliteIssueActivity(db, silent));
        const owner = yield* memberOf(db, ids.owner);
        const stranger = yield* memberOf(db, ids.member);
        yield* refusedWith({
          status: 403,
          detail: "Initiative membership requires a human administrator.",
        })(updateInitiativeWith(store, owner, ids.child, { version: 1, name: "Scoped" }));
        yield* refusedWith({ status: 404, detail: notFound })(
          updateInitiativeWith(store, stranger, ids.child, { version: 1, name: "Scoped" }),
        );
      }),
    ));
});

describe.skipIf(!testDatabase)("PostgreSQL initiative writes", () => {
  cases(async (use) => {
    const database = await isolatedDatabase("initiative_writes");
    try {
      await Effect.runPromise(
        Effect.flatMap(Database, (db) => use(postgresBackend(db))).pipe(
          Effect.provide(databaseLayer(database.url)),
        ),
      );
    } finally {
      await database.drop();
    }
  });
});
