import { agentNameValues } from "../src/db/sqlite-agent-name";
import { Database as SqliteFile } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { Database as PostgresDatabase, databaseLayer } from "../src/db";
import type { SelectedDatabase } from "../src/db/selected";
import { openSqlite } from "../src/db/sqlite";
import { sqliteRuntimeLayer } from "../src/db/sqlite-runtime";
import * as sqlite from "../src/db/sqlite-schema";
import { shipNameValues } from "../src/db/sqlite-ship-name";
import * as postgres from "../src/schema";
import { FleetReads, fleetReadsLayer } from "../src/stores/fleet-reads/queries";
import {
  fleetReadDto,
  fleetReadDtos,
  shipDtos,
  type FleetRead,
  type FleetReadPage,
  type ShipRow,
} from "../src/stores/fleet-reads/reads";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

// The same fleet store scenarios run against a migrated SQLite file and a fresh PostgreSQL database.

type PgDb = (typeof PostgresDatabase)["Service"];

type Fixture = {
  readonly org: string;
  readonly otherOrg: string;
  readonly emptyOrg: string;
  readonly admin: string;
  readonly alpha: string;
  readonly bravo: string;
  readonly charlie: string;
  readonly delta: string;
  readonly foreign: string;
  readonly zuluShip: string;
  readonly alphaShip: string;
  readonly betaShip: string;
  readonly admiral: string;
  readonly ada: string;
  readonly bea: string;
  readonly cleo: string;
  readonly milo: string;
  readonly human: string;
  readonly alphaTime: Date;
  readonly tieTime: Date;
  readonly deltaTime: Date;
  readonly foreignTime: Date;
  readonly shipCreated: Date;
  readonly shipUpdated: Date;
};

type Backend = {
  readonly fixture: Fixture;
  page(organisationId: string, limit: number, cursor?: string): Promise<FleetReadPage>;
  fleet(organisationId: string, reference: string): Promise<FleetRead | null>;
  ships(organisationId: string, fleetId: string): Promise<readonly ShipRow[] | null>;
  websocketUrls(): Promise<readonly string[]>;
  close(): Promise<void>;
};

function fleetBackend<E>(
  fixture: Fixture,
  close: Backend["close"],
  database: Layer.Layer<SelectedDatabase, E>,
): Backend {
  const store = fleetReadsLayer.pipe(Layer.provide(database));
  const run = <A, F>(read: (fleetReads: FleetReads["Service"]) => Effect.Effect<A, F>) =>
    Effect.runPromise(Effect.flatMap(FleetReads, read).pipe(Effect.provide(store)));
  return {
    fixture,
    close,
    page: (org, limit, cursor) => run((reads) => reads.page(org, limit, cursor)),
    fleet: (org, reference) => run((reads) => reads.find(org, reference)),
    ships: (org, id) => run((reads) => reads.ships(org, id)),
    websocketUrls: () => run((reads) => reads.websocketUrls),
  };
}

const id = () => crypto.randomUUID();

function fleetFixture(): Fixture {
  return {
    org: id(),
    otherOrg: id(),
    emptyOrg: id(),
    admin: id(),
    // Charlie's ID sorts after Bravo's, so the equal-time tie continues by ID descending. Both
    // contain hex letters, so an upper-case cursor anchor differs from the stored canonical text.
    alpha: "ffffffff-ffff-4fff-8fff-fffffffffff1",
    bravo: "00000000-0000-4000-8000-0000000000bb",
    charlie: "00000000-0000-4000-8000-0000000000cc",
    delta: "ffffffff-ffff-4fff-8fff-fffffffffff2",
    foreign: id(),
    zuluShip: "00000000-0000-4000-8000-000000000201",
    alphaShip: "00000000-0000-4000-8000-000000000202",
    betaShip: "00000000-0000-4000-8000-000000000203",
    admiral: id(),
    ada: id(),
    bea: id(),
    cleo: id(),
    milo: id(),
    human: id(),
    alphaTime: new Date("2026-03-03T00:00:00.250Z"),
    tieTime: new Date("2026-02-02T00:00:00.500Z"),
    deltaTime: new Date("2026-01-01T00:00:00.000Z"),
    foreignTime: new Date("2026-04-04T00:00:00.125Z"),
    shipCreated: new Date("2026-03-01T00:00:00.001Z"),
    shipUpdated: new Date("2026-03-02T00:00:00.002Z"),
  };
}

function organisations(fixture: Fixture) {
  return [
    { id: fixture.org, provider: "dev" as const, externalId: `fleet-reads-${fixture.org}` },
    {
      id: fixture.otherOrg,
      provider: "dev" as const,
      externalId: `fleet-reads-${fixture.otherOrg}`,
    },
    {
      id: fixture.emptyOrg,
      provider: "dev" as const,
      externalId: `fleet-reads-${fixture.emptyOrg}`,
    },
  ];
}

function fleetRows(fixture: Fixture) {
  return [
    {
      id: fixture.alpha,
      organisationId: fixture.org,
      slug: "alpha",
      name: "Alpha fleet",
      ircHost: "irc.alpha.example.com",
      ircPort: 6697,
      ircTls: true,
      ircWebsocketUrl: "wss://irc.alpha.example.com/webirc",
      starbaseChannel: "#alpha-starbase",
      commandChannel: "#alpha-command",
      fleetApiUrl: "https://alpha.example.com/api",
      agentsViewUrl: "https://alpha.example.com/agents",
      legacyRearAdmiralName: "Stale Admiral",
      legacyCaptainNames: ["Stale Captain"],
      vmHost: "alpha.example.com",
      version: 7,
      createdAt: fixture.alphaTime,
      updatedAt: fixture.alphaTime,
    },
    {
      id: fixture.bravo,
      organisationId: fixture.org,
      slug: fixture.alpha,
      name: "Bravo fleet",
      version: 2,
      createdAt: fixture.tieTime,
      updatedAt: fixture.tieTime,
    },
    {
      id: fixture.charlie,
      organisationId: fixture.org,
      slug: "charlie",
      name: "Charlie fleet",
      ircWebsocketUrl: "wss://irc.alpha.example.com/webirc",
      version: 3,
      createdAt: fixture.tieTime,
      updatedAt: fixture.tieTime,
    },
    {
      id: fixture.delta,
      organisationId: fixture.org,
      slug: "delta",
      name: "Delta fleet",
      version: 4,
      createdAt: fixture.deltaTime,
      updatedAt: fixture.deltaTime,
    },
    {
      id: fixture.foreign,
      organisationId: fixture.otherOrg,
      slug: "alpha",
      name: "Foreign alpha",
      ircWebsocketUrl: "wss://irc.bravo.example.com:8097",
      version: 5,
      createdAt: fixture.foreignTime,
      updatedAt: fixture.foreignTime,
    },
  ];
}

function shipRows(fixture: Fixture) {
  return [
    {
      id: fixture.zuluShip,
      organisationId: fixture.org,
      fleetId: fixture.alpha,
      name: "Zulu",
      channel: "#zulu",
      version: 1,
      createdAt: fixture.shipCreated,
      updatedAt: fixture.shipUpdated,
    },
    {
      id: fixture.alphaShip,
      organisationId: fixture.org,
      fleetId: fixture.alpha,
      name: "alpha ship",
      channel: null,
      version: 1,
      createdAt: fixture.shipCreated,
      updatedAt: fixture.shipUpdated,
    },
    {
      id: fixture.betaShip,
      organisationId: fixture.org,
      fleetId: fixture.alpha,
      name: "Beta",
      channel: "#beta",
      version: 1,
      createdAt: fixture.shipCreated,
      updatedAt: fixture.shipUpdated,
    },
  ];
}

function agent(overrides: {
  id: string;
  displayName: string;
  agentRank: "rearAdmiral" | "captain" | "crew";
  agentShipId: string | null;
  agentShip: string;
  agentIrcNick: string;
  active?: boolean;
}) {
  return {
    organisationId: "",
    subject: `${overrides.id}@example.com`,
    ...agentNameValues({ name: overrides.displayName }),
    role: "member" as const,
    active: overrides.active ?? true,
    agentRank: overrides.agentRank,
    agentFleet: "alpha",
    agentShip: overrides.agentShip,
    agentFleetId: "",
    agentShipId: overrides.agentShipId,
    agentModel: "example-model",
    agentIrcNick: overrides.agentIrcNick,
    username: overrides.agentIrcNick,
    registeredById: "",
    id: overrides.id,
  };
}

function userRows(fixture: Fixture) {
  return [
    {
      id: fixture.admin,
      organisationId: fixture.org,
      subject: `admin-${fixture.admin}@example.com`,
      displayName: "Avery Admin",
      role: "admin" as const,
      active: true,
    },
    {
      ...agent({
        id: fixture.admiral,
        ...agentNameValues({ name: "Zara Admiral" }),
        agentRank: "rearAdmiral",
        agentShipId: fixture.zuluShip,
        agentShip: "Not used",
        agentIrcNick: "admiral",
      }),
      organisationId: fixture.org,
      agentFleetId: fixture.alpha,
      registeredById: fixture.admin,
    },
    {
      ...agent({
        id: fixture.ada,
        ...agentNameValues({ name: "Ada Captain" }),
        agentRank: "captain",
        agentShipId: fixture.alphaShip,
        agentShip: "Not used",
        agentIrcNick: "ada",
      }),
      organisationId: fixture.org,
      agentFleetId: fixture.alpha,
      registeredById: fixture.admin,
    },
    {
      ...agent({
        id: fixture.bea,
        ...agentNameValues({ name: "Bea Captain" }),
        agentRank: "captain",
        agentShipId: fixture.betaShip,
        agentShip: "Not used",
        agentIrcNick: "bea",
      }),
      organisationId: fixture.org,
      agentFleetId: fixture.alpha,
      registeredById: fixture.admin,
    },
    {
      ...agent({
        id: fixture.cleo,
        ...agentNameValues({ name: "Cleo Captain" }),
        agentRank: "captain",
        agentShipId: fixture.betaShip,
        agentShip: "Not used",
        agentIrcNick: "cleo",
        active: false,
      }),
      organisationId: fixture.org,
      agentFleetId: fixture.alpha,
      registeredById: fixture.admin,
    },
    {
      ...agent({
        id: fixture.milo,
        ...agentNameValues({ name: "Milo Crew" }),
        agentRank: "crew",
        agentShipId: null,
        agentShip: "Legacy Crew",
        agentIrcNick: "milo",
      }),
      organisationId: fixture.org,
      agentFleetId: fixture.alpha,
      registeredById: fixture.admin,
    },
    {
      id: fixture.human,
      organisationId: fixture.org,
      subject: `human-${fixture.human}@example.com`,
      displayName: "Human Member",
      role: "member" as const,
      active: true,
      agentFleetId: fixture.alpha,
    },
  ];
}

async function openSqliteBackend() {
  const { path, drop } = await isolatedSqliteDatabase();
  const fixture = fleetFixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(openSqlite(path), (db) =>
        Effect.gen(function* () {
          yield* db.insert(sqlite.organisations).values(organisations(fixture));
          yield* db.insert(sqlite.fleets).values(fleetRows(fixture));
          yield* db
            .insert(sqlite.ships)
            .values(shipRows(fixture).map((ship) => ({ ...ship, ...shipNameValues(ship) })));
          yield* db.insert(sqlite.users).values(userRows(fixture));
        }),
      ),
    ),
  );
  return { backend: fleetBackend(fixture, drop, sqliteRuntimeLayer(path)), path };
}

async function openPostgresBackend() {
  const database = await isolatedDatabase("fleet_reads");
  const layer = databaseLayer(database.url, 2);
  const fixture = fleetFixture();
  await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* PostgresDatabase;
      yield* db.insert(postgres.organisations).values(organisations(fixture));
      yield* db.insert(postgres.fleets).values(fleetRows(fixture));
      yield* db.insert(postgres.ships).values(shipRows(fixture));
      yield* db.insert(postgres.users).values(userRows(fixture));
    }).pipe(Effect.provide(layer)),
  );
  const run = <A, E>(use: (db: PgDb) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.flatMap(PostgresDatabase, use).pipe(Effect.provide(layer)));
  return { backend: fleetBackend(fixture, () => database.drop(), layer), run };
}

function cursorParts(cursor: string) {
  const [time, fleetId, extra] = Buffer.from(cursor, "base64").toString("utf8").split("|");
  return { time, fleetId, extra };
}

function defineScenarios(getBackend: () => Backend) {
  test("lists fleets newest first and continues an equal-time tie from the cursor", async () => {
    const { fixture, page } = getBackend();
    const first = await page(fixture.org, 2);
    expect(first.reads.map(({ fleet }) => fleet.id)).toEqual([fixture.alpha, fixture.charlie]);
    expect(fleetReadDtos(first.reads).size).toBe(2);
    expect(first.nextCursor).not.toBeNull();
    expect(cursorParts(first.nextCursor!)).toEqual({
      time: "2026-02-02T00:00:00.5000000+00:00",
      fleetId: fixture.charlie,
      extra: undefined,
    });

    const second = await page(fixture.org, 2, first.nextCursor!);
    expect(second.reads.map(({ fleet }) => fleet.id)).toEqual([fixture.bravo, fixture.delta]);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.reads, ...second.reads].map(({ fleet }) => fleet.id)).size).toBe(4);

    // readCursor accepts an upper-case UUID, as PostgreSQL's uuid comparison does.
    const upperCursor = Buffer.from(
      `2026-02-02T00:00:00.5000000+00:00|${fixture.charlie.toUpperCase()}`,
    ).toString("base64");
    expect((await page(fixture.org, 2, upperCursor)).reads.map(({ fleet }) => fleet.id)).toEqual([
      fixture.bravo,
      fixture.delta,
    ]);
  });

  test("scopes pages to the organisation and returns an empty page", async () => {
    const { fixture, page } = getBackend();
    expect((await page(fixture.otherOrg, 10)).reads.map(({ fleet }) => fleet.id)).toEqual([
      fixture.foreign,
    ]);
    expect((await page(fixture.org, 10)).reads.map(({ fleet }) => fleet.id)).toEqual([
      fixture.alpha,
      fixture.charlie,
      fixture.bravo,
      fixture.delta,
    ]);
    expect(await page(fixture.emptyOrg, 10)).toEqual({ reads: [], nextCursor: null });
  });

  test("maps the fleet fields, roster order and ship order", async () => {
    const { fixture, fleet } = getBackend();
    const read = await fleet(fixture.org, "alpha");
    expect(read).not.toBeNull();
    expect(fleetReadDto(read!)).toEqual({
      id: fixture.alpha,
      slug: "alpha",
      name: "Alpha fleet",
      ircHost: "irc.alpha.example.com",
      ircPort: 6697,
      ircTls: true,
      ircWebsocketUrl: "wss://irc.alpha.example.com/webirc",
      vmHost: "alpha.example.com",
      starbaseChannel: "#alpha-starbase",
      commandChannel: "#alpha-command",
      fleetApiUrl: "https://alpha.example.com/api",
      agentsViewUrl: "https://alpha.example.com/agents",
      rearAdmiralName: "Zara Admiral",
      captainNames: ["Ada Captain", "Bea Captain", "Cleo Captain"],
      irc: {
        host: "irc.alpha.example.com",
        port: 6697,
        tls: true,
        websocketUrl: "wss://irc.alpha.example.com/webirc",
      },
      createdAt: fixture.alphaTime.toISOString(),
      updatedAt: fixture.alphaTime.toISOString(),
      version: 7,
      agents: [
        {
          userId: fixture.admiral,
          name: "Zara Admiral",
          rank: "rearAdmiral",
          shipId: fixture.zuluShip,
          ship: "Zulu",
          ircNick: "admiral",
          shipChannel: "#zulu",
          available: true,
        },
        {
          userId: fixture.ada,
          name: "Ada Captain",
          rank: "captain",
          shipId: fixture.alphaShip,
          ship: "alpha ship",
          ircNick: "ada",
          shipChannel: null,
          available: true,
        },
        {
          userId: fixture.bea,
          name: "Bea Captain",
          rank: "captain",
          shipId: fixture.betaShip,
          ship: "Beta",
          ircNick: "bea",
          shipChannel: "#beta",
          available: true,
        },
        {
          userId: fixture.cleo,
          name: "Cleo Captain",
          rank: "captain",
          shipId: fixture.betaShip,
          ship: "Beta",
          ircNick: "cleo",
          shipChannel: "#beta",
          available: false,
        },
        {
          userId: fixture.milo,
          name: "Milo Crew",
          rank: "crew",
          shipId: null,
          ship: "Legacy Crew",
          ircNick: "milo",
          shipChannel: null,
          available: true,
        },
      ],
      ships: [
        { id: fixture.alphaShip, name: "alpha ship", channel: null },
        { id: fixture.betaShip, name: "Beta", channel: "#beta" },
        { id: fixture.zuluShip, name: "Zulu", channel: "#zulu" },
      ],
    });
  });

  test("resolves a slug and a UUID reference in either case", async () => {
    const { fixture, fleet } = getBackend();
    expect((await fleet(fixture.org, "alpha"))?.fleet.id).toBe(fixture.alpha);
    expect((await fleet(fixture.org, fixture.alpha.toUpperCase()))?.fleet.id).toBe(fixture.alpha);
  });

  test("prefers an ID over another fleet's matching slug", async () => {
    const { fixture, fleet } = getBackend();
    expect((await fleet(fixture.org, fixture.alpha))?.fleet.id).toBe(fixture.alpha);
  });

  test("returns nothing for a missing or foreign fleet", async () => {
    const { fixture, fleet } = getBackend();
    expect(await fleet(fixture.org, "missing")).toBeNull();
    expect(await fleet(fixture.org, fixture.foreign)).toBeNull();
    expect(await fleet(fixture.emptyOrg, "alpha")).toBeNull();
  });

  test("lists ships in stable name order inside the fleet boundary", async () => {
    const { fixture, ships } = getBackend();
    const expected = [
      {
        id: fixture.alphaShip,
        fleetId: fixture.alpha,
        name: "alpha ship",
        channel: null,
        createdAt: fixture.shipCreated.toISOString(),
        updatedAt: fixture.shipUpdated.toISOString(),
        version: 1,
      },
      {
        id: fixture.betaShip,
        fleetId: fixture.alpha,
        name: "Beta",
        channel: "#beta",
        createdAt: fixture.shipCreated.toISOString(),
        updatedAt: fixture.shipUpdated.toISOString(),
        version: 1,
      },
      {
        id: fixture.zuluShip,
        fleetId: fixture.alpha,
        name: "Zulu",
        channel: "#zulu",
        createdAt: fixture.shipCreated.toISOString(),
        updatedAt: fixture.shipUpdated.toISOString(),
        version: 1,
      },
    ];
    const listed = (await ships(fixture.org, fixture.alpha))!;
    expect(shipDtos(listed)).toEqual(expected);
    for (const row of listed) expect(row).not.toHaveProperty("nameKey");
    expect(shipDtos((await ships(fixture.org, fixture.alpha.toUpperCase()))!)).toEqual(expected);
    expect(await ships(fixture.org, fixture.charlie)).toEqual([]);
    expect(await ships(fixture.org, fixture.foreign)).toBeNull();
    expect(await ships(fixture.org, id())).toBeNull();
  });

  test("lists the WebSocket addresses of every organisation's fleets once each", async () => {
    expect([...(await getBackend().websocketUrls())].sort()).toEqual([
      "wss://irc.alpha.example.com/webirc",
      "wss://irc.bravo.example.com:8097",
    ]);
  });
}

describe("the SQLite fleet read store", () => {
  let backend: Backend | undefined;
  let path: string | undefined;
  beforeAll(async () => {
    ({ backend, path } = await openSqliteBackend());
  });
  afterAll(async () => {
    await backend?.close();
  });

  defineScenarios(() => backend!);

  test("reads the last committed snapshot while a writer holds its transaction", async () => {
    const writer = new SqliteFile(path!);
    try {
      writer.run("PRAGMA busy_timeout = 100");
      writer.run("BEGIN IMMEDIATE");
      writer.run("UPDATE fleets SET name = 'Uncommitted' WHERE id = ?", [backend!.fixture.alpha]);

      const page = await backend!.page(backend!.fixture.org, 10);
      expect(page.reads.find(({ fleet }) => fleet.id === backend!.fixture.alpha)?.fleet.name).toBe(
        "Alpha fleet",
      );
    } finally {
      writer.run("ROLLBACK");
      writer.close();
    }
  });
});

describe.skipIf(!testDatabase)("the PostgreSQL fleet read store", () => {
  let postgresBackend: Awaited<ReturnType<typeof openPostgresBackend>> | undefined;
  beforeAll(async () => {
    postgresBackend = await openPostgresBackend();
  });
  afterAll(async () => {
    await postgresBackend?.backend.close();
  });

  defineScenarios(() => postgresBackend!.backend);

  test("continues between PostgreSQL fleet timestamps in the same millisecond", async () => {
    const { backend, run } = postgresBackend!;
    const organisationId = id();
    const newer = "00000000-0000-4000-8000-000000000001";
    const older = "00000000-0000-4000-8000-000000000002";
    await run((db) =>
      Effect.andThen(
        db.insert(postgres.organisations).values({
          id: organisationId,
          provider: "dev",
          externalId: `fleet-reads-${organisationId}`,
        }),
        db.insert(postgres.fleets).values([
          {
            id: newer,
            organisationId,
            name: "Newer",
            slug: "newer",
            createdAt: sql`'2026-02-02T00:00:00.500002Z'::timestamptz`,
          },
          {
            id: older,
            organisationId,
            name: "Older",
            slug: "older",
            createdAt: sql`'2026-02-02T00:00:00.500001Z'::timestamptz`,
          },
        ]),
      ),
    );

    const first = await backend.page(organisationId, 1);
    expect(first.reads.map(({ fleet }) => fleet.id)).toEqual([newer]);
    expect(cursorParts(first.nextCursor!).time).toBe("2026-02-02T00:00:00.5000020+00:00");
    const second = await backend.page(organisationId, 1, first.nextCursor!);
    expect(second.reads.map(({ fleet }) => fleet.id)).toEqual([older]);
    expect(second.nextCursor).toBeNull();
  });
});
