import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import * as postgres from "../src/schema";
import { changeStakeholderWith, type StakeholderChange } from "../src/stores/stakeholders/policy";
import {
  changeStakeholderPostgres,
  getStakeholderPostgres,
  stakeholderStorePostgres,
} from "../src/stores/stakeholders/postgres";
import {
  changeStakeholderSqlite,
  getStakeholderSqlite,
  stakeholderStoreSqlite,
} from "../src/stores/stakeholders/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

function fixture() {
  const organisationId = crypto.randomUUID();
  const otherOrg = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const foreignUser = crypto.randomUUID();
  const initiativeId = crypto.randomUUID();
  const foreign = crypto.randomUUID();
  const archived = crypto.randomUUID();
  const child = crypto.randomUUID();
  return {
    initiativeId,
    foreign,
    child,
    organisations: [organisationId, otherOrg].map((id) => ({
      id,
      provider: "dev" as const,
      externalId: id,
    })),
    users: [
      { id: ownerId, organisationId, subject: "owner", displayName: "Owner" },
      { id: crypto.randomUUID(), organisationId, subject: "colleague", displayName: "Colleague" },
      { id: foreignUser, organisationId: otherOrg, subject: "owner", displayName: "Other owner" },
    ],
    initiatives: [
      { id: initiativeId, organisationId, ownerId, name: "Active" },
      { id: archived, organisationId, ownerId, name: "Archived", archived: true },
      { id: child, organisationId, ownerId, name: "Child", parentId: archived },
      { id: foreign, organisationId: otherOrg, ownerId: foreignUser, name: "Foreign" },
    ],
  };
}

const contact = { name: "Ada", role: "Editor", slackHandle: "ada", teamsHandle: null };
type Contact = { id: string; name: string; role: string; slackHandle: string | null };
type Change = (
  member: Member,
  initiativeId: string,
  input: StakeholderChange,
) => Effect.Effect<Contact, unknown>;
type Get = (member: Member, initiativeId: string, id: string) => Effect.Effect<Contact, unknown>;

function verify(
  data: ReturnType<typeof fixture>,
  [owner, colleague, foreign]: readonly Member[],
  get: Get,
  change: Change,
  audit: (
    id: string,
  ) => Effect.Effect<readonly { action: string; actorId: string | null }[], unknown>,
) {
  return Effect.gen(function* () {
    expect(
      yield* Effect.flip(change(colleague!, data.initiativeId, { create: contact })),
    ).toMatchObject({
      status: 403,
    });
    expect(yield* Effect.flip(change(owner!, data.child, { create: contact }))).toMatchObject({
      status: 409,
    });
    expect(yield* Effect.flip(change(owner!, data.foreign, { create: contact }))).toMatchObject({
      status: 404,
    });
    const made = yield* change(owner!, data.initiativeId, { create: contact });
    expect(yield* get(colleague!, data.initiativeId.toUpperCase(), made.id.toUpperCase())).toEqual(
      made,
    );
    expect(yield* Effect.flip(get(foreign!, data.initiativeId, made.id))).toMatchObject({
      status: 404,
    });
    expect(
      yield* Effect.flip(
        change(owner!, data.initiativeId, { id: made.id, edit: { slackHandle: null } }),
      ),
    ).toMatchObject({ status: 400 });
    expect(
      yield* change(owner!, data.initiativeId, { id: made.id, edit: { name: "Ada Editor" } }),
    ).toMatchObject({ name: "Ada Editor" });
    yield* change(owner!, data.initiativeId, { id: made.id, remove: true });
    expect(yield* Effect.flip(get(owner!, data.initiativeId, made.id))).toMatchObject({
      status: 404,
    });
    const entries = yield* audit(made.id);
    expect(entries.map(({ action }) => action).sort()).toEqual([
      "initiativeStakeholderCreated",
      "initiativeStakeholderDeleted",
      "initiativeStakeholderUpdated",
    ]);
    expect(entries.map(({ actorId }) => actorId)).toEqual([owner!.id, owner!.id, owner!.id]);
  });
}

function verifyRollback(
  mutation: Effect.Effect<never, unknown>,
  contacts: Effect.Effect<readonly unknown[], unknown>,
  audits: Effect.Effect<readonly unknown[], unknown>,
) {
  return Effect.gen(function* () {
    expect(yield* Effect.flip(mutation)).toBe("forced rollback");
    expect(yield* contacts).toEqual([]);
    expect(yield* audits).toHaveLength(3);
  });
}

test("SQLite checks stakeholder scope, branch rules and audit attribution", () =>
  withSqlite((db) =>
    Effect.gen(function* () {
      const data = fixture();
      yield* db.insert(sqlite.organisations).values(data.organisations);
      const members = yield* db.insert(sqlite.users).values(data.users).returning();
      yield* db.insert(sqlite.initiatives).values(data.initiatives);
      yield* verify(
        data,
        members,
        (member, initiativeId, id) => getStakeholderSqlite(db, member, initiativeId, id),
        (member, initiativeId, input) => changeStakeholderSqlite(db, member, initiativeId, input),
        (id) => db.select().from(sqlite.auditLogs).where(eq(sqlite.auditLogs.entityId, id)),
      );
      const [owner] = members;
      yield* verifyRollback(
        db.transaction((tx) =>
          changeStakeholderWith(stakeholderStoreSqlite(tx, owner!), owner!, data.initiativeId, {
            create: contact,
          }).pipe(Effect.andThen(Effect.fail("forced rollback"))),
        ),
        db.select().from(sqlite.initiativeStakeholders),
        db.select().from(sqlite.auditLogs),
      );
    }),
  ));

describe.skipIf(!testDatabase)("PostgreSQL stakeholder store", () => {
  test("checks stakeholder scope, branch rules and audit attribution", async () => {
    const database = await isolatedDatabase("stakeholder_store");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* Database;
          const data = fixture();
          yield* db.insert(postgres.organisations).values(data.organisations);
          const members = yield* db.insert(postgres.users).values(data.users).returning();
          yield* db.insert(postgres.initiatives).values(data.initiatives);
          yield* verify(
            data,
            members,
            (member, initiativeId, id) => getStakeholderPostgres(db, member, initiativeId, id),
            (member, initiativeId, input) =>
              changeStakeholderPostgres(db, member, initiativeId, input),
            (id) => db.select().from(postgres.auditLogs).where(eq(postgres.auditLogs.entityId, id)),
          );
          const [owner] = members;
          yield* verifyRollback(
            db.transaction((tx) =>
              changeStakeholderWith(
                stakeholderStorePostgres(tx, owner!),
                owner!,
                data.initiativeId,
                {
                  create: contact,
                },
              ).pipe(Effect.andThen(Effect.fail("forced rollback"))),
            ),
            db.select().from(postgres.initiativeStakeholders),
            db.select().from(postgres.auditLogs),
          );
        }).pipe(Effect.provide(databaseLayer(database.url))),
      );
    } finally {
      await database.drop();
    }
  });
});
