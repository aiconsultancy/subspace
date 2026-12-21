import { describe, expect, test } from "bun:test";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { and, eq, isNotNull } from "drizzle-orm";
import { Effect, Exit, Result } from "effect";
import { Database, databaseLayer } from "../src/db";
import type { SqliteDatabase } from "../src/db/sqlite";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import * as sqlite from "../src/db/sqlite-schema";
import { shipNameValues } from "../src/db/sqlite-ship-name";
import type { Member } from "../src/identity";
import * as postgres from "../src/schema";
import type {
  AgentAdministrationStore,
  AgentChange,
  AgentRegistration,
} from "../src/stores/agent-administration/contract";
import { changeAgentWith } from "../src/stores/agent-administration/policy";
import { agentAdministrationPostgres } from "../src/stores/agent-administration/postgres";
import { agentAdministrationSqlite } from "../src/stores/agent-administration/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

// The administrator's agent changes on a migrated SQLite file and a fresh migrated PostgreSQL
// database, with the same fictional organisation, fleets, ships, people and agents.

const seededAt = new Date("2026-12-01T12:00:00.000Z");

function fixture() {
  const organisationId = crypto.randomUUID();
  const admin = {
    id: crypto.randomUUID(),
    organisationId,
    subject: "admin@example.com",
    displayName: "Admin",
    role: "admin" as const,
    username: "admin",
  };
  const member = {
    id: crypto.randomUUID(),
    organisationId,
    subject: "member@example.com",
    displayName: "Member",
    role: "member" as const,
    username: "member",
  };
  const alpha = { id: crypto.randomUUID(), organisationId, slug: "alpha", name: "Alpha" };
  const beta = { id: crypto.randomUUID(), organisationId, slug: "beta", name: "Beta" };
  const bridge = { id: crypto.randomUUID(), organisationId, fleetId: alpha.id, name: "Bridge" };
  const lantern = { id: crypto.randomUUID(), organisationId, fleetId: beta.id, name: "Lantern" };
  const agent = (values: {
    readonly name: string;
    readonly nick: string;
    readonly fleet: typeof alpha;
    readonly ship: typeof bridge;
  }) => ({
    id: crypto.randomUUID(),
    organisationId,
    subject: `${values.nick}@example.com`,
    displayName: values.name,
    agentRank: "captain" as const,
    agentFleet: values.fleet.slug,
    agentFleetId: values.fleet.id,
    agentShip: values.ship.name,
    agentShipId: values.ship.id,
    agentModel: "example-model",
    registeredById: admin.id,
    agentIrcNick: values.nick,
    username: values.nick,
    active: true,
    createdAt: seededAt,
  });
  const ada = agent({ name: "Ada", nick: "ada", fleet: alpha, ship: bridge });
  const ouzel = agent({ name: "Ouzel", nick: "ouzel", fleet: beta, ship: lantern });
  const credential = {
    id: crypto.randomUUID(),
    organisationId,
    userId: ada.id,
    fingerprint: "a".repeat(64),
    algorithm: "EdDSA" as const,
    certificate: "certificate",
    publicKey: "public-key",
    scopes: ["api"] as ("api" | "irc")[],
    createdAt: seededAt,
  };
  return {
    organisations: [{ id: organisationId, provider: "dev" as const, externalId: "main" }],
    persons: [admin, member],
    fleets: [alpha, beta],
    ships: [bridge, lantern],
    agents: [ada, ouzel],
    credentials: [credential],
    organisationId,
    admin,
    member,
    alpha,
    beta,
    ada,
    ouzel,
  };
}

type Fixture = ReturnType<typeof fixture>;

const personAs = (
  person: Fixture["admin"] | Fixture["member"],
  agentRank: "captain" | null = null,
) => ({ ...person, agentRank, source: "rest" }) as unknown as Member;

const registration = (values: Partial<AgentRegistration> & Pick<AgentRegistration, "name">) =>
  ({
    rank: "captain",
    defaultModel: "example-model",
    serviceTokenClientId: `${values.name.toLowerCase()}@example.com`,
    ircNick: values.name.toLowerCase(),
    ...values,
  }) as AgentRegistration;

/** The store with its audit writes failing, so the change must roll back with them. */
const failingAudit = (store: AgentAdministrationStore): AgentAdministrationStore => ({
  transaction: (organisationId, work) =>
    store.transaction(organisationId, (edits) =>
      work({ ...edits, audit: () => Effect.die("audit failed") }),
    ),
  reactivation: (organisationId, work) =>
    store.reactivation(organisationId, (edits) =>
      work({ ...edits, audit: () => Effect.die("audit failed") }),
    ),
  isServiceAgent: store.isServiceAgent,
});

interface Engine {
  readonly seed: (data: Fixture) => Effect.Effect<void, unknown>;
  /** Runs an administrator change in the engine's transaction, with its audit optionally failing. */
  readonly change: (
    member: Member,
    change: AgentChange,
    id?: string,
    options?: { readonly auditFails?: boolean },
  ) => Effect.Effect<Record<string, unknown>, unknown>;
  readonly agent: (
    organisationId: string,
    name: string,
  ) => Effect.Effect<
    | {
        readonly version: number;
        readonly active: boolean;
        readonly fleetSlug: string | null;
        readonly shipId: string | null;
        readonly username: string | null;
      }
    | undefined,
    unknown
  >;
  readonly auditCount: (action: string) => Effect.Effect<number, unknown>;
  readonly credentialsRevoked: (agentId: string) => Effect.Effect<boolean[], unknown>;
  readonly shipNames: (fleetId: string) => Effect.Effect<readonly string[], unknown>;
  readonly retiredNames: (agentId: string) => Effect.Effect<readonly string[], unknown>;
}

type Open = <A>(use: (engine: Engine) => Effect.Effect<A, unknown>) => Promise<A>;

function sqliteEngine(db: SqliteDatabase): Engine {
  const store = agentAdministrationSqlite(sqliteIssueActivity(db, () => Effect.void));
  return {
    seed: (data) =>
      Effect.gen(function* () {
        yield* db.insert(sqlite.organisations).values(data.organisations);
        yield* db.insert(sqlite.users).values(data.persons);
        yield* db.insert(sqlite.fleets).values(data.fleets);
        yield* db
          .insert(sqlite.ships)
          .values(data.ships.map((ship) => ({ ...ship, ...shipNameValues(ship) })));
        yield* db.insert(sqlite.users).values(
          data.agents.map((agent) => ({
            ...agent,
            ...agentNameValues({ name: agent.displayName }),
          })),
        );
        yield* db.insert(sqlite.agentCredentials).values(data.credentials);
      }),
    change: (member, change, id, options) =>
      changeAgentWith(options?.auditFails ? failingAudit(store) : store, member, change, id),
    agent: (organisationId, name) =>
      db
        .select({ row: sqlite.users, fleetSlug: sqlite.fleets.slug })
        .from(sqlite.users)
        .leftJoin(sqlite.fleets, eq(sqlite.fleets.id, sqlite.users.agentFleetId))
        .where(
          and(
            eq(sqlite.users.organisationId, organisationId),
            eq(sqlite.users.agentNameKey, agentNameValues({ name }).agentNameKey),
            isNotNull(sqlite.users.agentRank),
          ),
        )
        .pipe(
          Effect.map(([found]) =>
            found
              ? {
                  version: found.row.version,
                  active: found.row.active,
                  fleetSlug: found.fleetSlug,
                  shipId: found.row.agentShipId,
                  username: found.row.username,
                }
              : undefined,
          ),
        ),
    auditCount: (action) =>
      db
        .select({ id: sqlite.auditLogs.id })
        .from(sqlite.auditLogs)
        .where(eq(sqlite.auditLogs.action, action))
        .pipe(Effect.map((rows) => rows.length)),
    credentialsRevoked: (agentId) =>
      db
        .select({ revokedAt: sqlite.agentCredentials.revokedAt })
        .from(sqlite.agentCredentials)
        .where(eq(sqlite.agentCredentials.userId, agentId))
        .pipe(Effect.map((rows) => rows.map((row) => row.revokedAt !== null))),
    shipNames: (fleetId) =>
      db
        .select({ name: sqlite.ships.name })
        .from(sqlite.ships)
        .where(eq(sqlite.ships.fleetId, fleetId))
        .pipe(Effect.map((rows) => rows.map((row) => row.name).sort())),
    retiredNames: (agentId) =>
      db
        .select({ name: sqlite.retiredUsernames.name })
        .from(sqlite.retiredUsernames)
        .where(eq(sqlite.retiredUsernames.userId, agentId))
        .pipe(Effect.map((rows) => rows.map((row) => row.name).sort())),
  };
}

function postgresEngine(url: string): Engine {
  const layer = databaseLayer(url, 4);
  const withDb = <A, E>(use: (db: (typeof Database)["Service"]) => Effect.Effect<A, E>) =>
    Effect.flatMap(Database, use).pipe(Effect.provide(layer));
  return {
    seed: (data) =>
      withDb((db) =>
        Effect.gen(function* () {
          yield* db.insert(postgres.organisations).values(data.organisations);
          yield* db.insert(postgres.users).values(data.persons);
          yield* db.insert(postgres.fleets).values(data.fleets);
          yield* db.insert(postgres.ships).values(data.ships);
          yield* db.insert(postgres.users).values(data.agents);
          yield* db.insert(postgres.agentCredentials).values(data.credentials);
        }),
      ),
    change: (member, change, id, options) =>
      withDb((db) => {
        const store = agentAdministrationPostgres(db);
        return changeAgentWith(
          options?.auditFails ? failingAudit(store) : store,
          member,
          change,
          id,
        );
      }),
    agent: (organisationId, name) =>
      withDb((db) =>
        db
          .select({ row: postgres.users, fleetSlug: postgres.fleets.slug })
          .from(postgres.users)
          .leftJoin(postgres.fleets, eq(postgres.fleets.id, postgres.users.agentFleetId))
          .where(
            and(
              eq(postgres.users.organisationId, organisationId),
              eq(postgres.users.displayName, name),
              isNotNull(postgres.users.agentRank),
            ),
          )
          .pipe(
            Effect.map(([found]) =>
              found
                ? {
                    version: found.row.version,
                    active: found.row.active,
                    fleetSlug: found.fleetSlug,
                    shipId: found.row.agentShipId,
                    username: found.row.username,
                  }
                : undefined,
            ),
          ),
      ),
    auditCount: (action) =>
      withDb((db) =>
        db
          .select({ id: postgres.auditLogs.id })
          .from(postgres.auditLogs)
          .where(eq(postgres.auditLogs.action, action))
          .pipe(Effect.map((rows) => rows.length)),
      ),
    credentialsRevoked: (agentId) =>
      withDb((db) =>
        db
          .select({ revokedAt: postgres.agentCredentials.revokedAt })
          .from(postgres.agentCredentials)
          .where(eq(postgres.agentCredentials.userId, agentId))
          .pipe(Effect.map((rows) => rows.map((row) => row.revokedAt !== null))),
      ),
    shipNames: (fleetId) =>
      withDb((db) =>
        db
          .select({ name: postgres.ships.name })
          .from(postgres.ships)
          .where(eq(postgres.ships.fleetId, fleetId))
          .pipe(Effect.map((rows) => rows.map((row) => row.name).sort())),
      ),
    retiredNames: (agentId) =>
      withDb((db) =>
        db
          .select({ name: postgres.retiredUsernames.name })
          .from(postgres.retiredUsernames)
          .where(eq(postgres.retiredUsernames.userId, agentId))
          .pipe(Effect.map((rows) => rows.map((row) => row.name).sort())),
      ),
  };
}

function expectRefusal(result: Result.Result<unknown, unknown>, status: number, message: RegExp) {
  if (!Result.isFailure(result)) throw new Error("Expected a refusal.");
  const failure = result.failure as {
    readonly status: number;
    readonly detail: string;
    readonly errors: Record<string, readonly string[]>;
  };
  expect(failure.status).toBe(status);
  expect([failure.detail, ...Object.values(failure.errors).flat()].join(" ")).toMatch(message);
}

function administrationTests(open: Open) {
  test("refuses changes by a member and by an agent acting as an administrator", () =>
    open((engine) =>
      Effect.gen(function* () {
        const data = fixture();
        yield* engine.seed(data);
        const body = registration({ name: "Vireo", fleetId: data.beta.id, ship: "Beacon" });
        expectRefusal(
          yield* Effect.result(
            engine.change(personAs(data.member), { kind: "register", registration: body }),
          ),
          403,
          /organisation administrator/,
        );
        const agentAdmin = { ...personAs(data.admin, "captain") };
        expectRefusal(
          yield* Effect.result(engine.change(agentAdmin, { kind: "register", registration: body })),
          403,
          /organisation administrator/,
        );
      }),
    ));

  test("registers a captain at version 1 and places its ship by name without a duplicate", () =>
    open((engine) =>
      Effect.gen(function* () {
        const data = fixture();
        yield* engine.seed(data);
        const admin = personAs(data.admin);
        const vireo = yield* engine.change(admin, {
          kind: "register",
          registration: registration({ name: "Vireo", fleetId: data.beta.id, ship: "Beacon" }),
        });
        expect(vireo).toMatchObject({
          name: "Vireo",
          fleet: "beta",
          ship: "Beacon",
          version: 1,
          isActive: true,
        });
        expect(yield* engine.shipNames(data.beta.id)).toEqual(["Beacon", "Lantern"]);

        const spark = yield* engine.change(admin, {
          kind: "register",
          registration: registration({ name: "Spark", fleetId: data.beta.id, ship: "BEACON" }),
        });
        expect(spark).toMatchObject({ name: "Spark", ship: "Beacon" });
        expect(spark.shipId).toBe(vireo.shipId);
        expect(yield* engine.shipNames(data.beta.id)).toEqual(["Beacon", "Lantern"]);

        const nova = yield* engine.change(admin, {
          kind: "register",
          registration: registration({ name: "Nova", fleetId: data.alpha.id, ship: "BEACON" }),
        });
        expect(nova).toMatchObject({ fleet: "alpha", ship: "BEACON" });
        expect(nova.shipId).not.toBe(vireo.shipId);
        expect(yield* engine.shipNames(data.alpha.id)).toEqual(["BEACON", "Bridge"]);
        expect(yield* engine.shipNames(data.beta.id)).toEqual(["Beacon", "Lantern"]);
      }),
    ));

  test("refuses captains without ships, rear admirals with ships and ships outside the fleet", () =>
    open((engine) =>
      Effect.gen(function* () {
        const data = fixture();
        yield* engine.seed(data);
        const admin = personAs(data.admin);
        const refuse = (body: AgentRegistration) =>
          Effect.result(engine.change(admin, { kind: "register", registration: body }));
        expectRefusal(
          yield* refuse(registration({ name: "Nova", fleetId: data.beta.id })),
          400,
          /A captain needs a ship/,
        );
        expectRefusal(
          yield* refuse(
            registration({
              name: "Helm",
              rank: "rearAdmiral",
              fleetId: data.beta.id,
              ship: "Beacon",
            }),
          ),
          400,
          /must not supply a ship/,
        );
        expectRefusal(
          yield* refuse(
            registration({ name: "Nova", fleetId: data.beta.id, shipId: data.ada.agentShipId! }),
          ),
          400,
          /Choose a ship in the selected fleet/,
        );
        expectRefusal(
          yield* refuse(
            registration({ name: "Nova", fleetId: crypto.randomUUID(), ship: "Beacon" }),
          ),
          400,
          /Fleet not found/,
        );
        expect(yield* engine.agent(data.organisationId, "Nova")).toBeUndefined();
      }),
    ));

  test("refuses a stale version and saves the current one, bumping the version", () =>
    open((engine) =>
      Effect.gen(function* () {
        const data = fixture();
        yield* engine.seed(data);
        const admin = personAs(data.admin);
        const edit = (version: number, model: string) =>
          Effect.result(
            engine.change(
              admin,
              {
                kind: "update",
                version,
                registration: registration({
                  name: "Ada",
                  fleetId: data.alpha.id,
                  shipId: data.ada.agentShipId!,
                  serviceTokenClientId: "ada@example.com",
                  ircNick: "ada",
                  defaultModel: model,
                }),
              },
              data.ada.id,
            ),
          );
        expectRefusal(yield* edit(2, "example-model-two"), 409, /Current version is 1/);
        expect(yield* engine.agent(data.organisationId, "Ada")).toMatchObject({ version: 1 });
        expect(Result.isSuccess(yield* edit(1, "example-model-two"))).toBe(true);
        expect(yield* engine.agent(data.organisationId, "Ada")).toMatchObject({ version: 2 });
      }),
    ));

  test("a repeated deactivation writes nothing and each lifecycle change audits once", () =>
    open((engine) =>
      Effect.gen(function* () {
        const data = fixture();
        yield* engine.seed(data);
        const admin = personAs(data.admin);
        const deactivated = yield* engine.change(
          admin,
          { kind: "deactivate", version: 1 },
          data.ada.id,
        );
        expect(deactivated).toMatchObject({ isActive: false });
        expect(yield* engine.agent(data.organisationId, "Ada")).toMatchObject({
          active: false,
          version: 2,
        });
        const again = yield* engine.change(admin, { kind: "deactivate", version: 2 }, data.ada.id);
        expect(again).toMatchObject({ isActive: false });
        expect(yield* engine.agent(data.organisationId, "Ada")).toMatchObject({ version: 2 });
        expect(yield* engine.auditCount("agentDeactivated")).toBe(1);

        const reactivated = yield* engine.change(
          admin,
          { kind: "activate", version: 2 },
          data.ada.id,
        );
        expect(reactivated).toMatchObject({ isActive: true });
        expect(yield* engine.agent(data.organisationId, "Ada")).toMatchObject({
          active: true,
          version: 3,
        });
        expect(yield* engine.auditCount("agentReactivated")).toBe(1);
      }),
    ));

  test("refuses names, nicks and subjects another record holds", () =>
    open((engine) =>
      Effect.gen(function* () {
        const data = fixture();
        yield* engine.seed(data);
        const admin = personAs(data.admin);
        const refuse = (change: AgentChange, id?: string) =>
          Effect.result(engine.change(admin, change, id));
        expectRefusal(
          yield* refuse({
            kind: "register",
            registration: registration({
              name: "Newcomer",
              fleetId: data.beta.id,
              ship: "Beacon",
              ircNick: "ada",
            }),
          }),
          409,
          /IRC nick ada is taken/,
        );
        expectRefusal(
          yield* refuse({
            kind: "register",
            registration: registration({
              name: "ada",
              fleetId: data.beta.id,
              ship: "Beacon",
              serviceTokenClientId: "newcomer@example.com",
              ircNick: "ada-two",
            }),
          }),
          409,
          /The name ada is taken/,
        );
        expectRefusal(
          yield* refuse(
            {
              kind: "update",
              version: 1,
              registration: registration({
                name: "Ada",
                fleetId: data.alpha.id,
                shipId: data.ada.agentShipId!,
                serviceTokenClientId: "ouzel@example.com",
                ircNick: "ada",
              }),
            },
            data.ada.id,
          ),
          409,
          /Register a new agent to bind a different account subject/,
        );
        expectRefusal(
          yield* refuse({
            kind: "register",
            registration: registration({
              name: "Nova",
              fleetId: data.beta.id,
              ship: "Beacon",
              serviceTokenClientId: "not-an-email",
            }),
          }),
          400,
          /account subject format/,
        );
      }),
    ));

  test("an agent's old IRC nick stays retired after a rename", () =>
    open((engine) =>
      Effect.gen(function* () {
        const data = fixture();
        yield* engine.seed(data);
        const admin = personAs(data.admin);
        yield* engine.change(
          admin,
          {
            kind: "update",
            registration: registration({
              name: "Avocet",
              ircNick: "avocet",
              serviceTokenClientId: data.ada.subject,
              fleetId: data.alpha.id,
              ship: "Bridge",
            }),
          },
          data.ada.id,
        );
        const reuse = yield* Effect.result(
          engine.change(admin, {
            kind: "register",
            registration: registration({
              name: "Sirius",
              ircNick: "ada",
              fleetId: data.alpha.id,
              ship: "Bridge",
            }),
          }),
        );
        expectRefusal(reuse, 409, /was used before/);
      }),
    ));

  test("only clearing the IRC nick retires it, not a case-only edit", () =>
    open((engine) =>
      Effect.gen(function* () {
        const data = fixture();
        yield* engine.seed(data);
        const admin = personAs(data.admin);
        const edit = (ircNick: string | null) =>
          engine.change(
            admin,
            {
              kind: "update",
              registration: registration({
                name: "Ada",
                ircNick,
                serviceTokenClientId: data.ada.subject,
                fleetId: data.alpha.id,
                ship: "Bridge",
              }),
            },
            data.ada.id,
          );
        yield* edit("ADA");
        expect(yield* engine.agent(data.organisationId, "Ada")).toMatchObject({ username: "ADA" });
        expect(yield* engine.retiredNames(data.ada.id)).toEqual([]);
        yield* edit(null);
        expect(yield* engine.agent(data.organisationId, "Ada")).toMatchObject({ username: null });
        expect(yield* engine.retiredNames(data.ada.id)).toEqual(["ada"]);
      }),
    ));

  test("moving an agent to another fleet revokes its credential and audits it once", () =>
    open((engine) =>
      Effect.gen(function* () {
        const data = fixture();
        yield* engine.seed(data);
        const admin = personAs(data.admin);
        const edit = (fleetId: string, ship: string, version: number, model: string) =>
          engine.change(
            admin,
            {
              kind: "update",
              version,
              registration: registration({
                name: "Ada",
                fleetId,
                ship,
                serviceTokenClientId: "ada@example.com",
                ircNick: "ada",
                defaultModel: model,
              }),
            },
            data.ada.id,
          );
        yield* edit(data.alpha.id, "Bridge", 1, "example-model-two");
        expect(yield* engine.credentialsRevoked(data.ada.id)).toEqual([false]);
        expect(yield* engine.auditCount("agentCredentialRevoked")).toBe(0);

        const moved = yield* edit(data.beta.id, "Lantern", 2, "example-model-two");
        expect(moved).toMatchObject({ fleet: "beta", ship: "Lantern", version: 3 });
        expect(yield* engine.credentialsRevoked(data.ada.id)).toEqual([true]);
        expect(yield* engine.auditCount("agentCredentialRevoked")).toBe(1);
      }),
    ));

  test("concurrent edits at one version leave one winner", () =>
    open((engine) =>
      Effect.gen(function* () {
        const data = fixture();
        yield* engine.seed(data);
        const admin = personAs(data.admin);
        const edit = (model: string) =>
          Effect.result(
            engine.change(
              admin,
              {
                kind: "update",
                version: 1,
                registration: registration({
                  name: "Ouzel",
                  fleetId: data.beta.id,
                  shipId: data.ouzel.agentShipId!,
                  serviceTokenClientId: "ouzel@example.com",
                  ircNick: "ouzel",
                  defaultModel: model,
                }),
              },
              data.ouzel.id,
            ),
          );
        const results = yield* Effect.all([edit("model-a"), edit("model-b")], {
          concurrency: "unbounded",
        });
        expect(results.filter(Result.isSuccess)).toHaveLength(1);
        expect(results.filter(Result.isFailure)).toHaveLength(1);
        expect(yield* engine.agent(data.organisationId, "Ouzel")).toMatchObject({ version: 2 });
      }),
    ));

  test("a failed audit rolls back the agent, new ship, credential revocation and retired name", () =>
    open((engine) =>
      Effect.gen(function* () {
        const data = fixture();
        yield* engine.seed(data);
        const exit = yield* Effect.exit(
          engine.change(
            personAs(data.admin),
            {
              kind: "update",
              version: 1,
              registration: registration({
                name: "Ada",
                fleetId: data.beta.id,
                ship: "Beacon",
                serviceTokenClientId: "ada@example.com",
                ircNick: "ada-moved",
              }),
            },
            data.ada.id,
            { auditFails: true },
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(yield* engine.agent(data.organisationId, "Ada")).toMatchObject({
          version: 1,
          fleetSlug: "alpha",
          username: "ada",
        });
        expect(yield* engine.shipNames(data.beta.id)).toEqual(["Lantern"]);
        expect(yield* engine.credentialsRevoked(data.ada.id)).toEqual([false]);
        expect(yield* engine.retiredNames(data.ada.id)).toEqual([]);
      }),
    ));
}

describe("SQLite agent administration", () => {
  administrationTests((use) => withSqlite((db) => use(sqliteEngine(db))));
});

describe.skipIf(!testDatabase)("PostgreSQL agent administration", () => {
  administrationTests(async (use) => {
    const database = await isolatedDatabase("agent_administration");
    try {
      return await Effect.runPromise(use(postgresEngine(database.url)));
    } finally {
      await database.drop();
    }
  });
});
