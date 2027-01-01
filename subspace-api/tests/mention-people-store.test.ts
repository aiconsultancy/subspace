import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import {
  mentionPeople,
  mentionStatuses,
  validatedMentions,
  validatedMentionsWith,
} from "../src/mentions";
import * as postgres from "../src/schema";
import { mentionPeopleSqlite } from "../src/stores/mention-people/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

function fixture() {
  const org = crypto.randomUUID();
  const other = crypto.randomUUID();
  const fleet = { id: crypto.randomUUID(), organisationId: org, slug: "current", name: "Current" };
  const ship = {
    id: crypto.randomUUID(),
    organisationId: org,
    fleetId: fleet.id,
    name: "Current ship",
  };
  return {
    org,
    fleet,
    ship,
    organisations: [org, other].map((id) => ({ id, externalId: id, provider: "dev" as const })),
    users: [
      {
        id: "00000000-0000-4000-8000-0000000000fa",
        organisationId: org,
        subject: "active",
        displayName: "Active",
        active: true,
        agentFleetId: fleet.id,
        agentShipId: ship.id,
        agentFleet: "legacy",
        agentShip: "Legacy ship",
      },
      {
        id: "00000000-0000-4000-8000-0000000000fb",
        organisationId: org,
        subject: "inactive",
        displayName: "Inactive",
        active: false,
        agentFleet: "historical",
        agentShip: "Historical ship",
      },
      {
        id: "00000000-0000-4000-8000-0000000000fc",
        organisationId: other,
        subject: "foreign",
        displayName: "Foreign",
        active: true,
      },
    ] as const,
  };
}

const mention = (id: string) => `@[Name](member:${id})`;

function assertPlacement(people: readonly Member[]) {
  expect(
    people
      .map(({ id, agentFleet, agentShip }) => ({ id, agentFleet, agentShip }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  ).toEqual([
    {
      id: "00000000-0000-4000-8000-0000000000fa",
      agentFleet: "current",
      agentShip: "Current ship",
    },
    {
      id: "00000000-0000-4000-8000-0000000000fb",
      agentFleet: "historical",
      agentShip: "Historical ship",
    },
  ]);
}

type Validate = (body?: string, old?: string) => Effect.Effect<readonly string[], unknown>;

function assertNewMentions(
  { users: [active, inactive, foreign] }: ReturnType<typeof fixture>,
  validate: Validate,
) {
  return Effect.gen(function* () {
    const oldBody = mention(inactive.id);
    const body = `${oldBody} ${mention(active.id.toUpperCase())} ${mention(active.id)}`;
    expect(yield* validate(body, oldBody)).toEqual([active.id]);
    expect(yield* validate("", oldBody)).toEqual([]);
    for (const { id } of [inactive, foreign]) {
      expect(yield* Effect.flip(validate(mention(id)))).toMatchObject({ status: 400 });
    }
  });
}

test("SQLite validates new mentions and renders unavailable members in old text", () =>
  withSqlite((db) =>
    db.transaction((tx) =>
      Effect.gen(function* () {
        const data = fixture();
        yield* tx.insert(sqlite.organisations).values(data.organisations);
        yield* tx.insert(sqlite.fleets).values(data.fleet);
        yield* tx.insert(sqlite.ships).values({ ...data.ship, nameKey: "current ship" });
        yield* tx.insert(sqlite.users).values([...data.users]);
        const read = (ids: string[]) => mentionPeopleSqlite(tx, data.org, ids);
        yield* assertNewMentions(data, (body, old) => validatedMentionsWith(read, body, old));
        const [active, inactive, foreign] = data.users;
        const people = yield* read([inactive.id, foreign.id, active.id]);
        expect(people.map(({ id }) => id)).toEqual([active.id, inactive.id]);
        assertPlacement(people);
        expect(
          mentionStatuses(mention(inactive.id), new Map(people.map((row) => [row.id, row]))),
        ).toEqual([
          {
            userId: inactive.id,
            status: "notMember",
            displayName: null,
            role: null,
            reason: null,
          },
        ]);
      }),
    ),
  ));

describe.skipIf(!testDatabase)("PostgreSQL mention people", () => {
  test("recognises only new mentions of active members in the same organisation", async () => {
    const database = await isolatedDatabase("mention_people");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* Database;
          const data = fixture();
          yield* db.insert(postgres.organisations).values(data.organisations);
          yield* db.insert(postgres.fleets).values(data.fleet);
          yield* db.insert(postgres.ships).values(data.ship);
          const [active, inactive] = data.users;
          const [member] = yield* db
            .insert(postgres.users)
            .values([...data.users])
            .returning();
          yield* assertNewMentions(data, (body, old) => validatedMentions(db, member!, body, old));
          const people = yield* mentionPeople(
            db,
            member!,
            data.users.map(({ id }) => id),
          );
          expect(people.map(({ id }) => id).sort()).toEqual([active.id, inactive.id]);
          assertPlacement(people);
          // A page of threads can name more people than one statement has bind parameters.
          const many = Array.from({ length: 66_000 }, () => crypto.randomUUID());
          const known = many.slice(0, 20);
          yield* db.insert(postgres.users).values(
            known.map((id) => ({
              id,
              organisationId: data.org,
              subject: id,
              displayName: "One of many",
            })),
          );
          // With statistics the plan no longer gives the order of the IDs by itself.
          yield* db.execute(sql`analyze users`);
          for (const ids of [many, known]) {
            const found = yield* mentionPeople(db, member!, ids);
            expect(found.map(({ id }) => id)).toEqual(known.toSorted());
          }
        }).pipe(Effect.provide(databaseLayer(database.url))),
      );
    } finally {
      await database.drop();
    }
  });
});
