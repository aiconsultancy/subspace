import { describe, expect, test } from "bun:test";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { Effect } from "effect";
import { chooseAgent, findAgents, type AgentListener } from "../src/agent-listener";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import * as sqlite from "../src/db/sqlite-schema";
import { shipNameValues } from "../src/db/sqlite-ship-name";
import type { Member } from "../src/identity";
import * as postgres from "../src/schema";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

const listener = {
  hostname: "127.0.0.1",
  port: 3001,
  provider: "dev",
  externalOrganisation: "local",
} satisfies AgentListener;

function fixture() {
  const organisationId = crypto.randomUUID();
  const other = crypto.randomUUID();
  const owner = crypto.randomUUID();
  const otherOwner = crypto.randomUUID();
  const fleet = { id: crypto.randomUUID(), organisationId, slug: "new", name: "New fleet" };
  const ship = { id: crypto.randomUUID(), organisationId, fleetId: fleet.id, name: "New ship" };
  const agent = (name: string, nick: string, active = true) => ({
    id: crypto.randomUUID(),
    organisationId,
    subject: `agent-${nick}`,
    ...agentNameValues({ name }),
    agentRank: "captain" as const,
    agentFleet: "old",
    agentShip: "Old ship",
    agentModel: "example-model",
    registeredById: owner,
    agentIrcNick: nick,
    username: nick,
    active,
  });
  return {
    organisations: [
      { id: organisationId, provider: "dev" as const, externalId: listener.externalOrganisation },
      { id: other, provider: "dev" as const, externalId: "other" },
    ],
    owners: [
      { id: owner, organisationId, subject: "owner", displayName: "Human" },
      { id: otherOwner, organisationId: other, subject: "owner", displayName: "Other owner" },
    ],
    fleet,
    ship,
    agents: [
      { ...agent("Ouzel", "ascender"), agentFleetId: fleet.id, agentShipId: ship.id },
      agent("Sleep", "ouzel", false),
      agent("Ascender", "second"),
      agent("İbis", "seabird"),
      { ...agent("Foreign", "elsewhere"), organisationId: other, registeredById: otherOwner },
    ],
  };
}

function verify<R>(find: (name: string) => Effect.Effect<readonly Member[], unknown, R>) {
  return Effect.gen(function* () {
    const candidates = yield* find("OUZEL");
    expect(candidates.map(({ displayName }) => displayName)).toEqual(["Ouzel", "Sleep"]);
    expect(yield* chooseAgent(candidates, "OUZEL")).toMatchObject({
      displayName: "Ouzel",
      agentFleet: "new",
      agentShip: "New ship",
    });
    expect(yield* Effect.flip(chooseAgent(yield* find("ascender"), "ascender"))).toMatchObject({
      status: 401,
    });
    expect(yield* Effect.flip(chooseAgent(yield* find("sleep"), "sleep"))).toMatchObject({
      status: 403,
    });
    expect(yield* find("human")).toEqual([]);
    expect(yield* find("elsewhere")).toEqual([]);
    expect(yield* find("ibis")).toEqual([]);
  });
}

test("SQLite agent directory keeps ASCII matching and organisation scope", () =>
  withSqlite((db) =>
    Effect.gen(function* () {
      const data = fixture();
      yield* db.insert(sqlite.organisations).values(data.organisations);
      yield* db.insert(sqlite.users).values(data.owners);
      yield* db.insert(sqlite.fleets).values(data.fleet);
      yield* db.insert(sqlite.ships).values({ ...data.ship, ...shipNameValues(data.ship) });
      yield* db.insert(sqlite.users).values(data.agents);
      yield* verify((name) => findAgents(listener, name)).pipe(
        Effect.provideService(SelectedDatabase, {
          backend: "sqlite",
          ...sqliteIssueActivity(db, () => Effect.void),
        }),
      );
    }),
  ));

describe.skipIf(!testDatabase)("PostgreSQL agent directory", () => {
  test("applies the same matching, ordering and actor rules", async () => {
    const database = await isolatedDatabase("agent_directory");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* Database;
          const data = fixture();
          yield* db.insert(postgres.organisations).values(data.organisations);
          yield* db.insert(postgres.users).values(data.owners);
          yield* db.insert(postgres.fleets).values(data.fleet);
          yield* db.insert(postgres.ships).values(data.ship);
          yield* db.insert(postgres.users).values(data.agents);
          yield* verify((name) => findAgents(listener, name));
        }).pipe(Effect.provide(databaseLayer(database.url))),
      );
    } finally {
      await database.drop();
    }
  });
});
