import { describe, expect, test } from "bun:test";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { and, eq, isNotNull } from "drizzle-orm";
import { Effect, Exit, Result } from "effect";
import { Database, databaseLayer } from "../src/db";
import type { SqliteDatabase } from "../src/db/sqlite";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import * as sqlite from "../src/db/sqlite-schema";
import { shipNameValues } from "../src/db/sqlite-ship-name";
import * as postgres from "../src/schema";
import type { AgentCatalogueEdits, OfficerFleet } from "../src/stores/agent-catalogue/contract";
import * as catalogue from "../src/stores/agent-catalogue/policy";
import { agentCataloguePostgres, agentReadsPostgres } from "../src/stores/agent-catalogue/postgres";
import {
  type AgentReadStore,
  getAgentWith,
  listAgentsWith,
} from "../src/stores/agent-catalogue/reads";
import { agentCatalogueSqlite, agentReadsSqlite } from "../src/stores/agent-catalogue/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

// The agent catalogue's name, officer and write operations on a migrated SQLite file and a fresh
// migrated PostgreSQL database, with the same fictional organisations, fleets, people and agents.

function fixture() {
  const organisationId = crypto.randomUUID();
  const otherOrganisationId = crypto.randomUUID();
  const owner = { id: crypto.randomUUID(), organisationId, subject: "owner" };
  const otherOwner = {
    id: crypto.randomUUID(),
    organisationId: otherOrganisationId,
    subject: "owner",
  };
  const alpha = { id: crypto.randomUUID(), organisationId, slug: "alpha", name: "Alpha" };
  const beta = { id: crypto.randomUUID(), organisationId, slug: "beta", name: "Beta" };
  const bridge = { id: crypto.randomUUID(), organisationId, fleetId: alpha.id, name: "Bridge" };
  const agent = (values: {
    readonly name: string;
    readonly nick: string;
    readonly fleet: typeof alpha;
    readonly registeredById: string;
    readonly organisationId: string;
    readonly fleetId?: string | null;
    readonly active?: boolean;
    readonly ship?: typeof bridge;
  }) => ({
    id: crypto.randomUUID(),
    organisationId: values.organisationId,
    subject: `subject-${values.nick}`,
    displayName: values.name,
    agentRank: "captain" as const,
    agentFleet: values.fleet.slug,
    agentFleetId: values.fleetId === undefined ? values.fleet.id : values.fleetId,
    agentShip: values.ship?.name ?? null,
    agentShipId: values.ship?.id ?? null,
    agentModel: "example-model",
    registeredById: values.registeredById,
    agentIrcNick: values.nick,
    username: values.nick,
    active: values.active ?? true,
    createdAt: new Date("2026-12-01T12:00:00.000Z"),
  });
  const ada = agent({
    name: "Ada",
    nick: "ada",
    fleet: alpha,
    registeredById: owner.id,
    organisationId,
    ship: bridge,
  });
  return {
    organisations: [
      { id: organisationId, provider: "dev" as const, externalId: "main" },
      { id: otherOrganisationId, provider: "dev" as const, externalId: "other" },
    ],
    persons: [
      { ...owner, displayName: "Owner", role: "admin" as const, username: "owner" },
      {
        ...otherOwner,
        displayName: "Other owner",
        role: "admin" as const,
        username: "other-owner",
      },
      {
        id: crypto.randomUUID(),
        organisationId,
        subject: "wren-subject",
        displayName: "Wren",
        username: "wren",
      },
    ],
    fleets: [alpha, beta],
    ships: [bridge],
    agents: [
      ada,
      agent({
        name: "Ouzel",
        nick: "ouzel",
        fleet: beta,
        registeredById: owner.id,
        organisationId,
      }),
      agent({
        name: "Sleep",
        nick: "sleepy",
        fleet: alpha,
        registeredById: owner.id,
        organisationId,
        active: false,
      }),
      agent({
        name: "Foreign",
        nick: "foreign",
        fleet: alpha,
        fleetId: null,
        registeredById: otherOwner.id,
        organisationId: otherOrganisationId,
      }),
    ],
    retired: { organisationId, name: "ghostnick", userId: ada.id },
    organisationId,
    owner,
    alpha,
    beta,
    bridge,
    ada,
  };
}

type Fixture = ReturnType<typeof fixture>;

interface AgentView {
  readonly displayName: string;
  readonly version: number;
  readonly fleetId: string | null;
  readonly shipId: string | null;
  readonly model: string | null;
  readonly active: boolean;
  readonly nameKey: string | null;
}

interface Engine {
  readonly seed: (data: Fixture) => Effect.Effect<void, unknown>;
  readonly read: <A, E>(
    organisationId: string,
    work: (store: AgentReadStore) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | unknown>;
  readonly run: <A, E>(
    work: (edits: AgentCatalogueEdits) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | unknown>;
  readonly agent: (
    organisationId: string,
    name: string,
  ) => Effect.Effect<AgentView | undefined, unknown>;
}

type Open = <A>(use: (engine: Engine) => Effect.Effect<A, unknown>) => Promise<A>;

function sqliteEngine(db: SqliteDatabase): Engine {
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
        yield* db.insert(sqlite.retiredUsernames).values(data.retired);
      }),
    read: (org, work) => work(agentReadsSqlite(db, org)),
    run: (work) =>
      agentCatalogueSqlite(sqliteIssueActivity(db, () => Effect.void)).transaction(work),
    agent: (organisationId, name) =>
      db
        .select()
        .from(sqlite.users)
        .where(
          and(
            eq(sqlite.users.organisationId, organisationId),
            eq(sqlite.users.displayName, name),
            isNotNull(sqlite.users.agentRank),
          ),
        )
        .pipe(
          Effect.map(([row]) =>
            row
              ? {
                  displayName: row.displayName,
                  version: row.version,
                  fleetId: row.agentFleetId,
                  shipId: row.agentShipId,
                  model: row.agentModel,
                  active: row.active,
                  nameKey: row.agentNameKey,
                }
              : undefined,
          ),
        ),
  };
}

function postgresEngine(url: string): Engine {
  const layer = databaseLayer(url, 4);
  return {
    seed: (data) =>
      Effect.flatMap(Database, (db) =>
        Effect.gen(function* () {
          yield* db.insert(postgres.organisations).values(data.organisations);
          yield* db.insert(postgres.users).values(data.persons);
          yield* db.insert(postgres.fleets).values(data.fleets);
          yield* db.insert(postgres.ships).values(data.ships);
          yield* db.insert(postgres.users).values(data.agents);
          yield* db.insert(postgres.retiredUsernames).values(data.retired);
        }),
      ).pipe(Effect.provide(layer)),
    read: (org, work) =>
      Effect.flatMap(Database, (db) => work(agentReadsPostgres(db, org))).pipe(
        Effect.provide(layer),
      ),
    run: (work) =>
      Effect.flatMap(Database, (db) => agentCataloguePostgres(db).transaction(work)).pipe(
        Effect.provide(layer),
      ),
    agent: (organisationId, name) =>
      Effect.flatMap(Database, (db) =>
        db
          .select()
          .from(postgres.users)
          .where(
            and(
              eq(postgres.users.organisationId, organisationId),
              eq(postgres.users.displayName, name),
              isNotNull(postgres.users.agentRank),
            ),
          )
          .pipe(
            Effect.map(([row]) =>
              row
                ? {
                    displayName: row.displayName,
                    version: row.version,
                    fleetId: row.agentFleetId,
                    shipId: row.agentShipId,
                    model: row.agentModel,
                    active: row.active,
                    nameKey: null,
                  }
                : undefined,
            ),
          ),
      ).pipe(Effect.provide(layer)),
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

const officerFleet = (fleet: {
  id: string;
  slug: string;
  organisationId: string;
}): OfficerFleet => ({
  id: fleet.id,
  slug: fleet.slug,
  organisationId: fleet.organisationId,
});

function catalogueTests(open: Open) {
  test("claimants keep self-exclusion, conditional ASCII names and boolean states", () =>
    open((engine) =>
      Effect.gen(function* () {
        const data = fixture();
        data.agents[0] = {
          ...data.ada,
          displayName: "Élan",
          agentIrcNick: "Signal",
          username: "Signal",
        };
        data.persons[2] = { ...data.persons[2]!, username: "Alias" };
        yield* engine.seed(data);
        const claim = {
          subject: "unclaimed",
          displayName: "Nobody",
          nameKey: "alias",
          nickKey: null,
          newName: false,
          newNick: false,
        };
        const find = (change: Partial<Parameters<AgentCatalogueEdits["claimants"]>[1]>) =>
          engine.run((edits) => edits.claimants(data.organisationId, { ...claim, ...change }));
        expect(yield* find({})).toEqual([]);
        expect(yield* find({ displayName: "ÉLAN" })).toMatchObject([
          { displayName: "Élan", active: true, fleet: "alpha" },
        ]);
        expect(yield* find({ displayName: "ÉLAN", excludeId: data.ada.id.toUpperCase() })).toEqual(
          [],
        );
        expect(yield* find({ newName: true })).toMatchObject([{ displayName: "Wren" }]);
        expect(yield* find({ nickKey: "signal" })).toMatchObject([{ displayName: "Élan" }]);
        expect(yield* find({ nickKey: "alias" })).toMatchObject([{ displayName: "Wren" }]);
        // Registration comparison is not the ASCII key used for nick-to-display-name claims.
        expect(yield* find({ nickKey: "élan", newNick: true })).toEqual([]);
        expect(yield* find({ nickKey: "Élan", newNick: false })).toEqual([]);
        expect(yield* find({ nickKey: "Élan", newNick: true })).toMatchObject([
          { displayName: "Élan" },
        ]);
        expect(yield* find({ subject: data.agents[2]!.subject })).toMatchObject([
          { displayName: "Sleep", active: false },
        ]);
        expect(yield* find({ subject: data.agents[3]!.subject, nickKey: "foreign" })).toEqual([]);
      }),
    ));

  test("pages only the organisation's agents and displays their linked fleet and ship", () =>
    open((engine) =>
      Effect.gen(function* () {
        const data = fixture();
        data.agents[0] = { ...data.ada, agentFleet: "old-alpha", agentShip: "Old bridge" };
        yield* engine.seed(data);
        yield* engine.read(data.organisationId, (reads) =>
          Effect.gen(function* () {
            const first = yield* listAgentsWith(reads, { limit: 2 });
            expect(first.items).toHaveLength(2);
            expect(first.nextCursor).not.toBeNull();
            const last = yield* listAgentsWith(reads, { cursor: first.nextCursor! });
            expect(last.nextCursor).toBeNull();
            expect([...first.items, ...last.items].map(({ userId }) => userId)).toEqual(
              data.agents
                .slice(0, 3)
                .map(({ id }) => id)
                .sort()
                .reverse(),
            );
            const ada = yield* getAgentWith(reads, data.ada.id.toUpperCase());
            expect(ada).toMatchObject({ name: "Ada", fleet: "alpha", ship: "Bridge" });
            expect(ada).not.toHaveProperty("agentNameKey");
            expectRefusal(
              yield* Effect.result(getAgentWith(reads, data.agents[3]!.id)),
              404,
              /not found/,
            );
            expectRefusal(
              yield* Effect.result(listAgentsWith(reads, { cursor: "invalid" })),
              400,
              /nextCursor/,
            );
          }),
        );
      }),
    ));

  test("finds officers by name within their fleet and organisation", () =>
    open((engine) =>
      Effect.gen(function* () {
        const data = fixture();
        yield* engine.seed(data);
        const find = (
          name: string,
          fleet = data.alpha,
          rank: "rearAdmiral" | "captain" = "captain",
        ) =>
          engine.run((edits) =>
            Effect.result(catalogue.findFleetOfficer(edits, officerFleet(fleet), { name, rank })),
          );

        const nobody = yield* find("Nobody");
        expect(Result.isSuccess(nobody) ? nobody.success : "refused").toBeUndefined();
        const found = yield* find("ADA");
        expect(Result.isSuccess(found) ? found.success?.displayName : undefined).toBe("Ada");
        expectRefusal(yield* find("Ada", data.beta), 409, /The name Ada is taken/);
        expectRefusal(yield* find("sleep"), 409, /is deactivated/);
        expectRefusal(yield* find("Ada", data.alpha, "rearAdmiral"), 409, /rank captain/);
        const foreign = yield* find("Foreign");
        expect(Result.isSuccess(foreign) ? foreign.success : "refused").toBeUndefined();
      }),
    ));

  test("refuses names, IRC nicks and subjects that another record holds", () =>
    open((engine) =>
      Effect.gen(function* () {
        const data = fixture();
        yield* engine.seed(data);
        const register = (name: string, nick: string) =>
          engine.run((edits) =>
            Effect.result(
              catalogue.registerFleetOfficer(
                edits,
                officerFleet(data.beta),
                undefined,
                { name, rank: "captain", model: "example-model", ircNick: nick },
                data.owner.id,
              ),
            ),
          );

        expectRefusal(yield* register("Newcomer", "wren"), 409, /IRC nick wren is taken/);
        expectRefusal(yield* register("wren", "wren-bot"), 409, /The name wren is taken/);
        expectRefusal(yield* register("Newcomer", "ada"), 409, /IRC nick ada is taken/);
        expectRefusal(yield* register("Ada", "ada-two"), 409, /The name Ada is taken/);
        expectRefusal(yield* register("Newcomer", "ghostnick"), 409, /was used before/);
        expectRefusal(yield* register("Newcomer", "guest"), 400, /reserved/);
        expectRefusal(
          yield* engine.run((edits) =>
            Effect.result(
              catalogue.checkAgentNames(edits, data.organisationId, {
                subject: data.ada.subject,
                displayName: "Newcomer",
                agentIrcNick: "newcomer",
              }),
            ),
          ),
          409,
          /already registered to agent Ada of fleet alpha/,
        );
        expect(Result.isSuccess(yield* register("Foreign", "foreign"))).toBe(true);
      }),
    ));

  test("registers an officer with its ship at version 1", () =>
    open((engine) =>
      Effect.gen(function* () {
        const data = fixture();
        yield* engine.seed(data);
        yield* engine.run((edits) =>
          catalogue.registerFleetOfficer(
            edits,
            officerFleet(data.alpha),
            data.bridge,
            { name: "Vireo", rank: "captain", model: "example-model", ircNick: "vireo" },
            data.owner.id,
          ),
        );
        expect(yield* engine.agent(data.organisationId, "Vireo")).toMatchObject({
          displayName: "Vireo",
          version: 1,
          fleetId: data.alpha.id,
          shipId: data.bridge.id,
          model: "example-model",
          active: true,
        });
      }),
    ));

  test("reconciles an officer as created, unchanged, changed and then refused", () =>
    open((engine) =>
      Effect.gen(function* () {
        const data = fixture();
        yield* engine.seed(data);
        const request = {
          name: "Lark",
          rank: "captain" as const,
          model: "example-model",
          ircNick: "lark",
        };
        const reconcile = (
          body: { name: string; rank: "rearAdmiral" | "captain"; model: string; ircNick: string },
          placed: Effect.Effect<{ id: string; name: string } | undefined> = Effect.succeed(
            data.bridge,
          ),
        ) =>
          engine.run((edits) =>
            catalogue.reconcileFleetOfficer(
              edits,
              officerFleet(data.alpha),
              body,
              data.owner.id,
              placed,
            ),
          );

        const created = yield* reconcile(request);
        expect(created).toMatchObject({ outcome: "created", shipId: data.bridge.id });
        const unchanged = yield* reconcile(request);
        expect(unchanged).toMatchObject({ outcome: "unchanged", id: created.id });
        expect(yield* engine.agent(data.organisationId, "Lark")).toMatchObject({ version: 1 });

        const revised = { ...request, ircNick: "lark-irc", model: "example-model-two" };
        const changed = yield* reconcile(revised);
        expect(changed).toMatchObject({ outcome: "changed", id: created.id });
        expect(yield* engine.agent(data.organisationId, "Lark")).toMatchObject({
          version: 2,
          model: "example-model-two",
        });
        expect(
          yield* engine.run((edits) =>
            edits.retiredHolder(data.organisationId, request.ircNick, undefined),
          ),
        ).toMatchObject({ displayName: "Lark" });

        const unplaced = yield* reconcile(revised, Effect.succeed(undefined));
        expect(unplaced).toMatchObject({ outcome: "changed", shipId: null });
        expect(yield* engine.agent(data.organisationId, "Lark")).toMatchObject({
          version: 3,
          shipId: null,
        });

        const refused = yield* Effect.result(reconcile({ ...request, rank: "rearAdmiral" }));
        expectRefusal(refused, 409, /registered with the rank captain/);
      }),
    ));

  test("rolls back agent inserts and renames with the transaction", () =>
    open((engine) =>
      Effect.gen(function* () {
        const data = fixture();
        yield* engine.seed(data);
        const rollback = new Error("rollback");

        const inserted = yield* Effect.exit(
          engine.run((edits) =>
            catalogue
              .registerFleetOfficer(
                edits,
                officerFleet(data.beta),
                undefined,
                { name: "Ghost", rank: "captain", model: "example-model", ircNick: "ghost" },
                data.owner.id,
              )
              .pipe(Effect.andThen(Effect.fail(rollback))),
          ),
        );
        expect(Exit.isFailure(inserted)).toBe(true);
        expect(yield* engine.agent(data.organisationId, "Ghost")).toBeUndefined();

        const renamed = yield* Effect.exit(
          engine.run((edits) =>
            Effect.gen(function* () {
              const held = yield* edits.agentNamed(data.organisationId, "Ada");
              yield* edits.updateAgent(held!.agent, { displayName: "Renamed" });
              return yield* Effect.fail(rollback);
            }),
          ),
        );
        expect(Exit.isFailure(renamed)).toBe(true);
        expect(yield* engine.agent(data.organisationId, "Ada")).toMatchObject({
          displayName: "Ada",
          version: 1,
        });
        expect(yield* engine.agent(data.organisationId, "Renamed")).toBeUndefined();
      }),
    ));
}

describe("SQLite agent catalogue", () => {
  catalogueTests((use) => withSqlite((db) => use(sqliteEngine(db))));

  test("compares display names by their key and rewrites the key with the name", () =>
    withSqlite((db) => {
      const engine = sqliteEngine(db);
      return Effect.gen(function* () {
        const data = fixture();
        yield* engine.seed(data);

        yield* engine.run((edits) =>
          Effect.gen(function* () {
            const held = yield* edits.agentNamed(data.organisationId, "Ada");
            return yield* edits.updateAgent(held!.agent, { displayName: "Élan" });
          }),
        );
        expect(yield* engine.agent(data.organisationId, "Élan")).toMatchObject({
          nameKey: "élan",
          version: 2,
        });

        const found = yield* engine.run((edits) =>
          Effect.result(
            catalogue.findFleetOfficer(edits, officerFleet(data.alpha), {
              name: "ÉLAN",
              rank: "captain",
            }),
          ),
        );
        expect(Result.isSuccess(found) ? found.success?.displayName : undefined).toBe("Élan");
        const former = yield* engine.run((edits) => edits.agentNamed(data.organisationId, "ada"));
        expect(former).toBeUndefined();
      });
    }));
});

describe.skipIf(!testDatabase)("PostgreSQL agent catalogue", () => {
  catalogueTests(async (use) => {
    const database = await isolatedDatabase("agent_catalogue");
    try {
      return await Effect.runPromise(use(postgresEngine(database.url)));
    } finally {
      await database.drop();
    }
  });
});
