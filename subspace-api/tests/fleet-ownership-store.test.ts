import { agentNameValues } from "../src/db/sqlite-agent-name";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database as SqliteFile } from "bun:sqlite";
import { eq } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import pg from "pg";
import { Database as PostgresDatabase, databaseLayer } from "../src/db";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import { problem } from "../src/problems";
import * as postgres from "../src/schema";
import type { FleetOwnershipReads } from "../src/stores/fleet-ownership/contract";
import {
  type DispatchInput,
  foreignFleetDetail,
  foreignFleetMoveDetail,
  foreignFleetReparentDetail,
  lockInitiativeFleetWith,
  lockProjectFleetWith,
  requireFleetOwnershipWith,
  requireMoveOwnershipWith,
  requireReparentOwnershipWith,
} from "../src/stores/fleet-ownership/policy";
import { fleetOwnershipPostgres } from "../src/stores/fleet-ownership/postgres";
import { fleetOwnershipSqlite } from "../src/stores/fleet-ownership/sqlite";
import { isolatedDatabase, lockWaiters, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

// One set of ownership scenarios, run against a migrated SQLite file and a migrated PostgreSQL
// database with the same fixture. Each scenario decides inside one write transaction, as callers do.

const names = [
  "org",
  "otherOrg",
  "owner",
  "foreignOwner",
  "admiral",
  "captain",
  "betaAdmiral",
  "drifter",
  "alpha",
  "beta",
  "foreignFleet",
  "alphaRoot",
  "alphaChild",
  "betaOverride",
  "loose",
  "cycleA",
  "cycleB",
  "foreignInitiative",
  "shifting",
  "contested",
  "raced",
  "directProject",
  "inheritedProject",
  "overriddenProject",
  "unfleetedProject",
  "loneProject",
  "cycleProject",
  "foreignProject",
  "shiftingProject",
  "contestedProject",
  "racedProject",
  "racer",
] as const;
type Fixture = Record<(typeof names)[number], string>;

type Actor = Pick<Member, "id" | "organisationId" | "agentRank">;
type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

/** The writes a scenario makes inside the engine's transaction, beside its ownership reads. */
type Tx = {
  readonly reads: FleetOwnershipReads;
  readonly setFleet: (initiativeId: string, fleetId: string | null) => Effect.Effect<void, unknown>;
  readonly setInitiative: (
    projectId: string,
    initiativeId: string | null,
  ) => Effect.Effect<void, unknown>;
};

type Backend = {
  readonly fixture: Fixture;
  transact<A, E>(use: (tx: Tx) => Effect.Effect<A, E>): Promise<A>;
  close(): Promise<void>;
};

const forbidden = problem(403, foreignFleetDetail);
const forbiddenMove = problem(403, foreignFleetMoveDetail);
const forbiddenReparent = problem(403, foreignFleetReparentDetail);
const notFound = problem(404, "Project not found.");

const actor = (
  id: string,
  organisationId: string,
  agentRank: Member["agentRank"] = null,
): Actor => ({
  id,
  organisationId,
  agentRank,
});

/** The decision as a caller sees it: `allowed`, or the problem the decision refuses with. */
const verdict = <E>(decision: Effect.Effect<void, E>) =>
  Effect.match(decision, { onFailure: (error) => error, onSuccess: () => "allowed" as const });

const dispatch = (
  b: Backend,
  who: Actor,
  projectId: string,
  input: DispatchInput = { assigneeId: b.fixture.captain },
) => b.transact((tx) => verdict(requireFleetOwnershipWith(tx.reads, who, projectId, input)));
const move = (b: Backend, who: Actor, source: string, destination: string) =>
  b.transact((tx) => verdict(requireMoveOwnershipWith(tx.reads, who, source, destination)));
const reparent = (b: Backend, who: Actor, initiativeId: string, parentId: string | null) =>
  b.transact((tx) => verdict(requireReparentOwnershipWith(tx.reads, who, initiativeId, parentId)));
const fleetOf = (b: Backend, projectId: string) =>
  b.transact((tx) => lockProjectFleetWith(tx.reads, b.fixture.org, projectId));

function fixtureIds(): Fixture {
  return Object.fromEntries(names.map((name) => [name, crypto.randomUUID()])) as Fixture;
}

/**
 * The fixture rows, shaped for both schemas. The initiatives and projects are commented with the
 * ownership case each one covers.
 */
function rows(f: Fixture) {
  const user = (organisationId: string, id: string, displayName: string) => ({
    id,
    organisationId,
    subject: `${id}@example.com`,
    displayName,
  });
  const agent = (
    organisationId: string,
    id: string,
    displayName: string,
    agentRank: Member["agentRank"],
    agentFleet: string,
    agentFleetId: string | null,
  ) => ({
    ...user(organisationId, id, displayName),
    ...agentNameValues({ name: displayName }),
    role: "member" as const,
    agentRank,
    agentFleet,
    agentFleetId,
    agentModel: "example-model",
    registeredById: f.owner,
  });
  const initiative = (
    id: string,
    organisationId: string,
    ownerId: string,
    fleetId: string | null,
    parentId: string | null,
  ) => ({ id, organisationId, name: `Initiative ${id.slice(0, 8)}`, ownerId, fleetId, parentId });
  const project = (
    id: string,
    key: string,
    organisationId: string,
    leadId: string,
    initiativeId: string | null,
  ) => ({
    id,
    organisationId,
    key,
    name: key,
    leadId,
    createdByUserId: leadId,
    defaultStateId: crypto.randomUUID(),
    initiativeId,
  });
  return {
    organisations: [
      { id: f.org, provider: "dev" as const, externalId: `fleet-ownership-${f.org}` },
      { id: f.otherOrg, provider: "dev" as const, externalId: `fleet-ownership-${f.otherOrg}` },
    ],
    fleets: [
      { id: f.alpha, organisationId: f.org, slug: "alpha", name: "Alpha fleet" },
      { id: f.beta, organisationId: f.org, slug: "beta", name: "Beta fleet" },
      { id: f.foreignFleet, organisationId: f.otherOrg, slug: "foreign", name: "Foreign fleet" },
    ],
    users: [
      user(f.org, f.owner, "Owner"),
      agent(f.org, f.admiral, "Alpha admiral", "rearAdmiral", "alpha", f.alpha),
      agent(f.org, f.captain, "Alpha captain", "captain", "alpha", f.alpha),
      agent(f.org, f.betaAdmiral, "Beta admiral", "rearAdmiral", "beta", f.beta),
      agent(f.org, f.drifter, "Drifter", "rearAdmiral", "unlisted", null),
      user(f.otherOrg, f.foreignOwner, "Foreign owner"),
    ],
    initiatives: [
      // A fleet on the root, inherited by its child, overridden by a sibling, and no fleet at all.
      initiative(f.alphaRoot, f.org, f.owner, f.alpha, null),
      initiative(f.alphaChild, f.org, f.owner, null, f.alphaRoot),
      initiative(f.betaOverride, f.org, f.owner, f.beta, f.alphaRoot),
      initiative(f.loose, f.org, f.owner, null, null),
      // A corrupt cycle: cycleB's parent is cycleA, and cycleA's parent is set to cycleB after insert.
      initiative(f.cycleA, f.org, f.owner, null, null),
      initiative(f.cycleB, f.org, f.owner, null, f.cycleA),
      initiative(f.shifting, f.org, f.owner, f.alpha, null),
      initiative(f.contested, f.org, f.owner, f.alpha, null),
      initiative(f.raced, f.org, f.owner, f.alpha, null),
      initiative(f.foreignInitiative, f.otherOrg, f.foreignOwner, f.foreignFleet, null),
    ],
    projects: [
      project(f.directProject, "DIR", f.org, f.owner, f.alphaRoot),
      project(f.inheritedProject, "INH", f.org, f.owner, f.alphaChild),
      project(f.overriddenProject, "OVR", f.org, f.owner, f.betaOverride),
      project(f.unfleetedProject, "FREE", f.org, f.owner, f.loose),
      project(f.loneProject, "LONE", f.org, f.owner, null),
      project(f.cycleProject, "LOOP", f.org, f.owner, f.cycleA),
      project(f.shiftingProject, "SHIFT", f.org, f.owner, f.shifting),
      project(f.contestedProject, "CONT", f.org, f.owner, f.contested),
      project(f.racedProject, "RACE", f.org, f.owner, f.raced),
      project(f.racer, "RACER", f.org, f.owner, f.alphaChild),
      project(f.foreignProject, "FOR", f.otherOrg, f.foreignOwner, f.foreignInitiative),
    ],
  };
}

function seedSqlite(db: SqliteDatabase, f: Fixture) {
  const data = rows(f);
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values(data.organisations);
    yield* db.insert(sqlite.fleets).values(data.fleets);
    yield* db.insert(sqlite.users).values(data.users);
    yield* db.insert(sqlite.initiatives).values(data.initiatives);
    yield* db.insert(sqlite.projects).values(data.projects);
    yield* db
      .update(sqlite.initiatives)
      .set({ parentId: f.cycleB })
      .where(eq(sqlite.initiatives.id, f.cycleA));
  });
}

function seedPostgres(db: EffectPgDatabase, f: Fixture) {
  const data = rows(f);
  return Effect.gen(function* () {
    yield* db.insert(postgres.organisations).values(data.organisations);
    yield* db.insert(postgres.fleets).values(data.fleets);
    yield* db.insert(postgres.users).values(data.users);
    yield* db.insert(postgres.initiatives).values(data.initiatives);
    yield* db.insert(postgres.projects).values(data.projects);
    yield* db
      .update(postgres.initiatives)
      .set({ parentId: f.cycleB })
      .where(eq(postgres.initiatives.id, f.cycleA));
  });
}

function sqliteTx(tx: SqliteTransaction): Tx {
  return {
    reads: fleetOwnershipSqlite(tx),
    setFleet: (initiativeId, fleetId) =>
      tx
        .update(sqlite.initiatives)
        .set({ fleetId })
        .where(eq(sqlite.initiatives.id, initiativeId))
        .pipe(Effect.asVoid),
    setInitiative: (projectId, initiativeId) =>
      tx
        .update(sqlite.projects)
        .set({ initiativeId })
        .where(eq(sqlite.projects.id, projectId))
        .pipe(Effect.asVoid),
  };
}

function pgTx(tx: EffectPgDatabase): Tx {
  return {
    reads: fleetOwnershipPostgres(tx),
    setFleet: (initiativeId, fleetId) =>
      tx
        .update(postgres.initiatives)
        .set({ fleetId })
        .where(eq(postgres.initiatives.id, initiativeId))
        .pipe(Effect.asVoid),
    setInitiative: (projectId, initiativeId) =>
      tx
        .update(postgres.projects)
        .set({ initiativeId })
        .where(eq(postgres.projects.id, projectId))
        .pipe(Effect.asVoid),
  };
}

type SqliteBackend = Backend & { readonly path: string };

async function openSqliteBackend(): Promise<SqliteBackend> {
  const { path, drop } = await isolatedSqliteDatabase();
  const fixture = fixtureIds();
  const run = <A, E>(use: (db: SqliteDatabase) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(path), use)));
  await run((db) => seedSqlite(db, fixture));
  return {
    fixture,
    path,
    transact: <A, E>(use: (tx: Tx) => Effect.Effect<A, E>) =>
      run((db) => db.transaction((tx) => use(sqliteTx(tx)))),
    close: drop,
  };
}

type PostgresStore = Awaited<ReturnType<typeof isolatedDatabase>>;

async function openPostgresBackend(): Promise<{ backend: Backend; database: PostgresStore }> {
  const database = await isolatedDatabase("fleet_ownership");
  const fixture = fixtureIds();
  const layer = databaseLayer(database.url, 2);
  const run = <A, E>(use: (db: EffectPgDatabase) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.flatMap(PostgresDatabase, use).pipe(Effect.provide(layer)));
  await run((db) => seedPostgres(db, fixture));
  return {
    database,
    backend: {
      fixture,
      transact: <A, E>(use: (tx: Tx) => Effect.Effect<A, E>) =>
        run((db) => db.transaction((tx) => use(pgTx(tx)))),
      close: () => database.drop(),
    },
  };
}

function defineScenarios(backend: () => Backend) {
  test("ownership reads keep null fields distinct from missing and cross-tenant rows", async () => {
    const b = backend();
    const f = b.fixture;
    const missing = crypto.randomUUID();
    const seen = await b.transact((tx) =>
      Effect.gen(function* () {
        const human = yield* tx.reads.agent(f.org.toUpperCase(), f.owner.toUpperCase());
        const agent = yield* tx.reads.agent(f.org.toUpperCase(), f.admiral.toUpperCase());
        const project = yield* tx.reads.project(f.org.toUpperCase(), f.loneProject.toUpperCase());
        const initiative = yield* tx.reads.initiative(f.org.toUpperCase(), f.loose.toUpperCase());
        const absent = [];
        for (const id of [f.owner, missing]) {
          absent.push(yield* tx.reads.agent(f.otherOrg, id));
        }
        for (const id of [f.loneProject, missing]) {
          absent.push(yield* tx.reads.project(f.otherOrg, id));
        }
        for (const id of [f.loose, missing]) {
          absent.push(yield* tx.reads.initiative(f.otherOrg, id));
        }
        return { human, agent, project, initiative, absent };
      }),
    );
    expect(seen).toEqual({
      human: { agentRank: null, fleetId: null },
      agent: { agentRank: "rearAdmiral", fleetId: f.alpha },
      project: { initiativeId: null },
      initiative: { parentId: null, fleetId: null },
      absent: Array(6).fill(undefined),
    });
  });

  test("an agent dispatches in a project its fleet owns directly, and is refused in another fleet's", async () => {
    const b = backend();
    const f = b.fixture;
    expect(await dispatch(b, actor(f.admiral, f.org, "rearAdmiral"), f.directProject)).toBe(
      "allowed",
    );
    expect(await dispatch(b, actor(f.captain, f.org, "captain"), f.directProject)).toBe("allowed");
    expect(await dispatch(b, actor(f.betaAdmiral, f.org, "rearAdmiral"), f.directProject)).toEqual(
      forbidden,
    );
    expect(await fleetOf(b, f.directProject)).toBe(f.alpha);
  });

  test("an unfleeted initiative inherits the fleet of its nearest ancestor", async () => {
    const b = backend();
    const f = b.fixture;
    expect(await dispatch(b, actor(f.admiral, f.org, "rearAdmiral"), f.inheritedProject)).toBe(
      "allowed",
    );
    expect(
      await dispatch(b, actor(f.betaAdmiral, f.org, "rearAdmiral"), f.inheritedProject),
    ).toEqual(forbidden);
    expect(await fleetOf(b, f.inheritedProject)).toBe(f.alpha);
  });

  test("a fleet on a descendant overrides the fleet of its ancestor", async () => {
    const b = backend();
    const f = b.fixture;
    expect(await dispatch(b, actor(f.admiral, f.org, "rearAdmiral"), f.overriddenProject)).toEqual(
      forbidden,
    );
    expect(await dispatch(b, actor(f.betaAdmiral, f.org, "rearAdmiral"), f.overriddenProject)).toBe(
      "allowed",
    );
    expect(await fleetOf(b, f.overriddenProject)).toBe(f.beta);
    expect(await b.transact((tx) => lockInitiativeFleetWith(tx.reads, f.org, f.alphaChild))).toBe(
      f.alpha,
    );
  });

  test("humans, agents without a fleet and non-dispatch writes are never refused", async () => {
    const b = backend();
    const f = b.fixture;
    expect(await dispatch(b, actor(f.owner, f.org), f.overriddenProject)).toBe("allowed");
    expect(await dispatch(b, actor(f.drifter, f.org, "rearAdmiral"), f.overriddenProject)).toBe(
      "allowed",
    );
    expect(
      await dispatch(b, actor(f.admiral, f.org, "rearAdmiral"), f.overriddenProject, {
        assigneeId: null,
      }),
    ).toBe("allowed");
    // Naming `readyForAgents` at all is a dispatch, whichever value it carries.
    expect(
      await dispatch(b, actor(f.admiral, f.org, "rearAdmiral"), f.overriddenProject, {
        readyForAgents: false,
      }),
    ).toEqual(forbidden);
  });

  test("projects with no fleet on their path are open to every agent", async () => {
    const b = backend();
    const f = b.fixture;
    expect(await dispatch(b, actor(f.admiral, f.org, "rearAdmiral"), f.unfleetedProject)).toBe(
      "allowed",
    );
    expect(await dispatch(b, actor(f.betaAdmiral, f.org, "rearAdmiral"), f.loneProject)).toBe(
      "allowed",
    );
    expect(await fleetOf(b, f.unfleetedProject)).toBeNull();
    expect(await fleetOf(b, f.loneProject)).toBeNull();
  });

  test("a corrupt ancestry cycle ends without a fleet", async () => {
    const b = backend();
    const f = b.fixture;
    expect(await b.transact((tx) => lockInitiativeFleetWith(tx.reads, f.org, f.cycleB))).toBeNull();
    expect(await fleetOf(b, f.cycleProject)).toBeNull();
    expect(await dispatch(b, actor(f.admiral, f.org, "rearAdmiral"), f.cycleProject)).toBe(
      "allowed",
    );
    expect(await dispatch(b, actor(f.betaAdmiral, f.org, "rearAdmiral"), f.cycleProject)).toBe(
      "allowed",
    );
  });

  test("another organisation's projects and initiatives are not found", async () => {
    const b = backend();
    const f = b.fixture;
    expect(await dispatch(b, actor(f.admiral, f.org, "rearAdmiral"), f.foreignProject)).toEqual(
      notFound,
    );
    expect(
      await b.transact((tx) =>
        Effect.flip(lockProjectFleetWith(tx.reads, f.org, f.foreignProject)),
      ),
    ).toEqual(notFound);
    expect(
      await b.transact((tx) =>
        Effect.flip(lockProjectFleetWith(tx.reads, f.otherOrg, f.overriddenProject)),
      ),
    ).toEqual(notFound);
    expect(
      await b.transact((tx) => lockInitiativeFleetWith(tx.reads, f.org, f.foreignInitiative)),
    ).toBeNull();
    expect(
      await b.transact((tx) => lockInitiativeFleetWith(tx.reads, f.otherOrg, f.foreignInitiative)),
    ).toBe(f.foreignFleet);
  });

  test("a move may only join or leave projects of the agent's fleet or without one", async () => {
    const b = backend();
    const f = b.fixture;
    const admiral = actor(f.admiral, f.org, "rearAdmiral");
    expect(await move(b, admiral, f.directProject, f.loneProject)).toBe("allowed");
    expect(await move(b, admiral, f.loneProject, f.unfleetedProject)).toBe("allowed");
    expect(await move(b, admiral, f.directProject, f.overriddenProject)).toEqual(forbiddenMove);
    expect(await move(b, admiral, f.overriddenProject, f.loneProject)).toEqual(forbiddenMove);
    expect(
      await move(b, actor(f.betaAdmiral, f.org, "rearAdmiral"), f.directProject, f.loneProject),
    ).toEqual(forbiddenMove);
    expect(await move(b, actor(f.owner, f.org), f.overriddenProject, f.directProject)).toBe(
      "allowed",
    );
    expect(
      await move(b, actor(f.drifter, f.org, "rearAdmiral"), f.overriddenProject, f.directProject),
    ).toBe("allowed");
  });

  test("a reparent may not take an initiative out of, or place it under, another fleet", async () => {
    const b = backend();
    const f = b.fixture;
    const admiral = actor(f.admiral, f.org, "rearAdmiral");
    expect(await reparent(b, admiral, f.loose, f.alphaRoot)).toBe("allowed");
    expect(await reparent(b, admiral, f.alphaChild, null)).toBe("allowed");
    expect(await reparent(b, admiral, f.loose, f.betaOverride)).toEqual(forbiddenReparent);
    expect(await reparent(b, admiral, f.betaOverride, null)).toEqual(forbiddenReparent);
    expect(
      await reparent(b, actor(f.betaAdmiral, f.org, "rearAdmiral"), f.alphaChild, f.alphaRoot),
    ).toEqual(forbiddenReparent);
    expect(await reparent(b, actor(f.owner, f.org), f.betaOverride, null)).toBe("allowed");
  });

  test("a decision after a fleet change in the same transaction sees that change", async () => {
    const b = backend();
    const f = b.fixture;
    const who = actor(f.admiral, f.org, "rearAdmiral");
    const input = { assigneeId: f.captain };
    const decided = await b.transact((tx) =>
      Effect.gen(function* () {
        const before = yield* verdict(
          requireFleetOwnershipWith(tx.reads, who, f.shiftingProject, input),
        );
        yield* tx.setFleet(f.shifting, f.beta);
        const after = yield* verdict(
          requireFleetOwnershipWith(tx.reads, who, f.shiftingProject, input),
        );
        const fleet = yield* lockProjectFleetWith(tx.reads, f.org, f.shiftingProject);
        return { before, after, fleet };
      }),
    );
    expect(decided).toEqual({ before: "allowed", after: forbidden, fleet: f.beta });
    expect(await dispatch(b, who, f.shiftingProject, input)).toEqual(forbidden);
  });

  test("a decision after a project moves to another initiative in the same transaction sees the move", async () => {
    const b = backend();
    const f = b.fixture;
    const who = actor(f.admiral, f.org, "rearAdmiral");
    const input = { assigneeId: f.captain };
    const decided = await b.transact((tx) =>
      Effect.gen(function* () {
        const before = yield* verdict(requireFleetOwnershipWith(tx.reads, who, f.racer, input));
        yield* tx.setInitiative(f.racer, f.betaOverride);
        const after = yield* verdict(requireFleetOwnershipWith(tx.reads, who, f.racer, input));
        return { before, after };
      }),
    );
    expect(decided).toEqual({ before: "allowed", after: forbidden });
    expect(await dispatch(b, who, f.racer, input)).toEqual(forbidden);
  });

  test("matches UUID references in either case", async () => {
    const b = backend();
    const f = b.fixture;
    expect(
      await b.transact((tx) =>
        lockProjectFleetWith(tx.reads, f.org.toUpperCase(), f.inheritedProject.toUpperCase()),
      ),
    ).toBe(f.alpha);
    expect(
      await dispatch(b, actor(f.admiral, f.org, "rearAdmiral"), f.overriddenProject.toUpperCase()),
    ).toEqual(forbidden);
  });
}

describe("the SQLite fleet ownership store", () => {
  let backend: SqliteBackend | undefined;
  beforeAll(async () => {
    backend = await openSqliteBackend();
  });
  afterAll(async () => {
    await backend?.close();
  });

  defineScenarios(() => backend!);

  test("a competing ownership write waits until the decision's transaction commits", async () => {
    const { fixture: f, path } = backend!;
    const who = actor(f.admiral, f.org, "rearAdmiral");
    const input = { assigneeId: f.captain };
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const decider = yield* openSqlite(path);
          const writer = yield* openSqlite(path);
          yield* writer.$client`PRAGMA busy_timeout = 10`;
          return yield* decider.transaction((tx) =>
            Effect.gen(function* () {
              const before = yield* verdict(
                requireFleetOwnershipWith(fleetOwnershipSqlite(tx), who, f.contestedProject, input),
              );
              const competing = yield* Effect.match(
                writer.transaction((wtx) => sqliteTx(wtx).setFleet(f.contested, f.beta)),
                { onFailure: () => "blocked" as const, onSuccess: () => "written" as const },
              );
              const after = yield* verdict(
                requireFleetOwnershipWith(fleetOwnershipSqlite(tx), who, f.contestedProject, input),
              );
              return { before, competing, after };
            }),
          );
        }),
      ),
    );
    expect(seen).toEqual({ before: "allowed", competing: "blocked", after: "allowed" });
    await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(openSqlite(path), (writer) =>
          writer.transaction((wtx) => sqliteTx(wtx).setFleet(f.contested, f.beta)),
        ),
      ),
    );
    expect(
      await backend!.transact((tx) => lockProjectFleetWith(tx.reads, f.org, f.contestedProject)),
    ).toBe(f.beta);
  });

  test("a decision waits for an uncommitted ownership write in another connection", async () => {
    const { fixture: f, path } = backend!;
    const who = actor(f.admiral, f.org, "rearAdmiral");
    const input = { assigneeId: f.captain };
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const decider = yield* openSqlite(path);
          yield* decider.$client`PRAGMA busy_timeout = 10`;
          const holder = new SqliteFile(path);
          try {
            holder.run("BEGIN IMMEDIATE");
            holder.run("UPDATE initiatives SET fleet_id = ? WHERE id = ?", [f.beta, f.raced]);
            const blocked = yield* Effect.match(
              decider.transaction((tx) =>
                verdict(
                  requireFleetOwnershipWith(fleetOwnershipSqlite(tx), who, f.racedProject, input),
                ),
              ),
              { onFailure: () => "blocked" as const, onSuccess: (outcome) => outcome },
            );
            expect(blocked).toBe("blocked");
            holder.run("COMMIT");
          } finally {
            holder.close();
          }
        }),
      ),
    );
    expect(await dispatch(backend!, who, f.racedProject, input)).toEqual(forbidden);
  });
});

describe.skipIf(!testDatabase)("the PostgreSQL fleet ownership store", () => {
  let backend: Backend | undefined;
  let database: PostgresStore | undefined;
  beforeAll(async () => {
    ({ backend, database } = await openPostgresBackend());
  });
  afterAll(async () => {
    await backend?.close();
  });

  defineScenarios(() => backend!);

  test("a decision waits for a competing ownership write and then enforces it", async () => {
    const f = backend!.fixture;
    const who = actor(f.admiral, f.org, "rearAdmiral");
    const input = { assigneeId: f.captain };
    const holder = new pg.Client({ connectionString: database!.url });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("UPDATE initiatives SET fleet_id = $1 WHERE id = $2", [f.beta, f.raced]);
      const pending = backend!.transact((tx) =>
        verdict(requireFleetOwnershipWith(tx.reads, who, f.racedProject, input)),
      );
      pending.catch(() => {});
      await lockWaiters(database!.client, 1);
      await holder.query("COMMIT");
      expect(await pending).toEqual(forbidden);
    } finally {
      await holder.end();
    }
  }, 20_000);
});
