import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import * as sqlite from "../src/db/sqlite-schema";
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
  return {
    org,
    organisations: [org, other].map((id) => ({ id, externalId: id, provider: "dev" as const })),
    users: [
      {
        id: "00000000-0000-4000-8000-0000000000fa",
        organisationId: org,
        subject: "active",
        displayName: "Active",
        active: true,
      },
      {
        id: "00000000-0000-4000-8000-0000000000fb",
        organisationId: org,
        subject: "inactive",
        displayName: "Inactive",
        active: false,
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
        yield* tx.insert(sqlite.users).values([...data.users]);
        const read = (ids: string[]) => mentionPeopleSqlite(tx, data.org, ids);
        yield* assertNewMentions(data, (body, old) => validatedMentionsWith(read, body, old));
        const [active, inactive, foreign] = data.users;
        const people = yield* read([active.id, inactive.id, foreign.id]);
        expect(people.map(({ id }) => id).sort()).toEqual([active.id, inactive.id]);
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
        }).pipe(Effect.provide(databaseLayer(database.url))),
      );
    } finally {
      await database.drop();
    }
  });
});
