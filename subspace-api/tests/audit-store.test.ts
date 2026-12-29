import { agentNameValues } from "../src/db/sqlite-agent-name";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Effect, Exit, Schema } from "effect";
import { type AuditFields, AuditQuery, listAuditWith, recordAudit } from "../src/audit";
import { Database, databaseLayer } from "../src/db";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import * as postgres from "../src/schema";
import type { AuditActor } from "../src/stores/audit/contract";
import { postgresAuditStore } from "../src/stores/audit/postgres";
import { recordAuditSqlite, sqliteAuditStore } from "../src/stores/audit/sqlite";
import type { isolatedDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];
type PostgresDatabase = Awaited<ReturnType<typeof isolatedDatabase>>;
type AuditInput = typeof AuditQuery.Type;

type Fixture = {
  readonly org: string;
  readonly otherOrg: string;
  readonly human: AuditActor;
  readonly agent: AuditActor;
  readonly foreign: AuditActor;
  readonly project: string;
  readonly foreignProject: string;
};

type Page = Effect.Success<ReturnType<typeof listAuditWith>>;

type Store = {
  seed(): Promise<Fixture>;
  record(actor: AuditActor, fields: AuditFields): Promise<void>;
  rollback(actor: AuditActor, fields: AuditFields): Promise<boolean>;
  list(actor: AuditActor, input: AuditInput): Promise<Page>;
  close(): Promise<void>;
};

const id = () => crypto.randomUUID();
const at = (date: Date) =>
  Schema.decodeUnknownSync(Schema.DateTimeUtcFromString)(date.toISOString());

const humanActor = (organisationId: string, actorId: string): AuditActor => ({
  id: actorId,
  organisationId,
  displayName: "Ada Human",
  role: "admin",
  agentRank: null,
  agentFleetId: null,
  source: "rest",
});
const agentActor = (organisationId: string, actorId: string): AuditActor => ({
  id: actorId,
  organisationId,
  ...agentNameValues({ name: "Ouzel Agent" }),
  role: "member",
  agentRank: "captain",
  agentFleetId: null,
  source: "mcp",
});

function seedSqlite(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const org = id();
    const otherOrg = id();
    const human = id();
    const agent = id();
    const foreign = id();
    const project = id();
    const foreignProject = id();
    yield* db.insert(sqlite.organisations).values([
      { id: org, provider: "dev", externalId: `audit-${org}` },
      { id: otherOrg, provider: "dev", externalId: `audit-${otherOrg}` },
    ]);
    yield* db.insert(sqlite.users).values([
      {
        id: human,
        organisationId: org,
        subject: `${human}@example.com`,
        displayName: "Ada Human",
        role: "admin",
      },
      {
        id: agent,
        organisationId: org,
        subject: `${agent}@agents.example.com`,
        ...agentNameValues({ name: "Ouzel Agent" }),
        agentRank: "captain",
        agentFleet: "alpha",
        agentModel: "example-model",
        agentIrcNick: "ouzel-agent",
        username: "ouzel-agent",
        registeredById: human,
      },
      {
        id: foreign,
        organisationId: otherOrg,
        subject: `${foreign}@example.com`,
        displayName: "Sam Foreign",
        role: "admin",
      },
    ]);
    yield* db.insert(sqlite.projects).values([
      {
        id: project,
        organisationId: org,
        key: "REL",
        name: "Audit project",
        leadId: human,
        createdByUserId: human,
        defaultStateId: id(),
      },
      {
        id: foreignProject,
        organisationId: otherOrg,
        key: "FOR",
        name: "Foreign audit project",
        leadId: foreign,
        createdByUserId: foreign,
        defaultStateId: id(),
      },
    ]);
    return {
      org,
      otherOrg,
      human: humanActor(org, human),
      agent: agentActor(org, agent),
      foreign: humanActor(otherOrg, foreign),
      project,
      foreignProject,
    } satisfies Fixture;
  });
}

function seedPostgres(db: PgDb) {
  return Effect.gen(function* () {
    const org = id();
    const otherOrg = id();
    const human = id();
    const agent = id();
    const foreign = id();
    const project = id();
    const foreignProject = id();
    yield* db.insert(postgres.organisations).values([
      { id: org, provider: "dev", externalId: `audit-${org}` },
      { id: otherOrg, provider: "dev", externalId: `audit-${otherOrg}` },
    ]);
    yield* db.insert(postgres.users).values([
      {
        id: human,
        organisationId: org,
        subject: `${human}@example.com`,
        displayName: "Ada Human",
        role: "admin",
      },
      {
        id: agent,
        organisationId: org,
        subject: `${agent}@agents.example.com`,
        ...agentNameValues({ name: "Ouzel Agent" }),
        agentRank: "captain",
        agentFleet: "alpha",
        agentModel: "example-model",
        agentIrcNick: "ouzel-agent",
        username: "ouzel-agent",
        registeredById: human,
      },
      {
        id: foreign,
        organisationId: otherOrg,
        subject: `${foreign}@example.com`,
        displayName: "Sam Foreign",
        role: "admin",
      },
    ]);
    yield* db.insert(postgres.projects).values([
      {
        id: project,
        organisationId: org,
        key: "REL",
        name: "Audit project",
        leadId: human,
        createdByUserId: human,
        defaultStateId: id(),
      },
      {
        id: foreignProject,
        organisationId: otherOrg,
        key: "FOR",
        name: "Foreign audit project",
        leadId: foreign,
        createdByUserId: foreign,
        defaultStateId: id(),
      },
    ]);
    return {
      org,
      otherOrg,
      human: humanActor(org, human),
      agent: agentActor(org, agent),
      foreign: humanActor(otherOrg, foreign),
      project,
      foreignProject,
    } satisfies Fixture;
  });
}

async function sqliteStore(): Promise<Store> {
  const { path, drop } = await isolatedSqliteDatabase();
  const withDatabase = <A, E>(use: (db: SqliteDatabase) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(path), use)));
  return {
    seed: () => withDatabase(seedSqlite),
    record: (actor, fields) =>
      withDatabase((db) => db.transaction((tx) => recordAuditSqlite(tx, actor, fields))).then(
        () => undefined,
      ),
    rollback: (actor, fields) =>
      withDatabase((db) =>
        Effect.exit(
          db.transaction((tx) =>
            Effect.gen(function* () {
              yield* recordAuditSqlite(tx, actor, fields);
              return yield* Effect.fail("roll back");
            }),
          ),
        ),
      ).then(Exit.isFailure),
    list: (actor, input) => withDatabase((db) => listAuditWith(sqliteAuditStore(db), actor, input)),
    close: drop,
  };
}

async function postgresStore(database: PostgresDatabase): Promise<Store> {
  const layer = databaseLayer(database.url, 4);
  const run = <A, E>(program: Effect.Effect<A, E, Database>) =>
    Effect.runPromise(program.pipe(Effect.provide(layer)));
  return {
    seed: () => run(Effect.flatMap(Database, seedPostgres)),
    record: (actor, fields) =>
      run(
        Effect.flatMap(Database, (db) => db.transaction((tx) => recordAudit(tx, actor, fields))),
      ).then(() => undefined),
    rollback: (actor, fields) =>
      run(
        Effect.flatMap(Database, (db) =>
          Effect.exit(
            db.transaction((tx) =>
              Effect.gen(function* () {
                yield* recordAudit(tx, actor, fields);
                return yield* Effect.fail("roll back");
              }),
            ),
          ),
        ),
      ).then(Exit.isFailure),
    list: (actor, input) =>
      run(Effect.flatMap(Database, (db) => listAuditWith(postgresAuditStore(db), actor, input))),
    close: () => database.drop(),
  };
}

const fields = (fixture: Fixture, overrides: Partial<AuditFields> = {}): AuditFields => ({
  action: "project.updated",
  entityType: "Project",
  entityId: fixture.project,
  projectId: fixture.project,
  summary: "Updated the project.",
  changes: {},
  ...overrides,
});

function auditStoreTests(open: () => Promise<Store>) {
  let store: Store;
  let fixture: Fixture;

  beforeAll(async () => {
    store = await open();
    fixture = await store.seed();
  });
  afterAll(async () => {
    await store.close();
  });

  test("keeps the authenticated officer and relayed crew on the same audit row", async () => {
    const entityId = id();
    const relayedCrew = { name: "Tern", model: "example-model" };
    await store.record(
      { ...fixture.agent, relayedCrew },
      fields(fixture, { entityId, changes: { subscribed: true } }),
    );
    const page = await store.list(fixture.human, { entityId });
    expect(page.items).toMatchObject([
      {
        actorId: fixture.agent.id,
        actorRank: "captain",
        relayedCrewName: relayedCrew.name,
        relayedCrewModel: relayedCrew.model,
        changes: { subscribed: true },
      },
    ]);
  });

  test("lists only the viewer's organisation", async () => {
    const entityId = id();
    await store.record(fixture.human, fields(fixture, { entityId, action: "shared.event" }));
    await store.record(
      fixture.foreign,
      fields(fixture, {
        entityId,
        projectId: fixture.foreignProject,
        action: "shared.event",
      }),
    );
    const home = await store.list(fixture.human, { entityId });
    expect(home.items.map(({ actorId }) => actorId)).toEqual([fixture.human.id]);
    const foreign = await store.list(fixture.foreign, { entityId });
    expect(foreign.items.map(({ actorId }) => actorId)).toEqual([fixture.foreign.id]);
  });

  test("hides organisation-wide records from agents", async () => {
    const entityId = id();
    await store.record(
      fixture.human,
      fields(fixture, { entityId, projectId: null, action: "organisation.updated" }),
    );
    await store.record(fixture.human, fields(fixture, { entityId, action: "project.updated" }));
    const human = await store.list(fixture.human, { entityId });
    expect(human.items).toHaveLength(2);
    const agent = await store.list(fixture.agent, { entityId });
    expect(agent.items).toHaveLength(1);
    expect(agent.items[0]).toMatchObject({
      projectId: fixture.project,
      action: "project.updated",
    });
  });

  test("leaves out the answer evidence that can quote the person's comment", async () => {
    const entityId = id();
    const answerProvenance = {
      channel: "mcpAgent",
      agentModel: "Claude Opus 5.5",
      evidenceKind: "agentConversation",
      evidenceReference: "Session 2026-12-10",
      evidenceExcerpt: "Go with all routes.",
    };
    await store.record(
      fixture.human,
      fields(fixture, {
        entityId,
        entityType: "Decision",
        action: "decisionStatusChanged",
        changes: { fields: ["status"], answerProvenance },
      }),
    );
    for (const actor of [fixture.human, fixture.agent]) {
      const [event] = (await store.list(actor, { entityId })).items;
      expect(event?.changes).toEqual({
        fields: ["status"],
        answerProvenance: {
          channel: "mcpAgent",
          agentModel: "Claude Opus 5.5",
          evidenceKind: "agentConversation",
        },
      });
    }
  });

  test("matches project, entity, action, actor and date filters", async () => {
    const entityType = `AuditFilter-${id()}`;
    const older = id();
    const newer = id();
    await store.record(
      fixture.human,
      fields(fixture, {
        entityType,
        entityId: older,
        action: "filter.one",
        summary: "Older row.",
      }),
    );
    await Bun.sleep(5);
    await store.record(
      fixture.agent,
      fields(fixture, {
        entityType,
        entityId: newer,
        action: "filter.two",
        summary: "Newer row.",
      }),
    );

    const all = await store.list(fixture.human, { entityType });
    expect(all.items).toHaveLength(2);
    expect(await store.list(fixture.human, { entityType, project: "REL" })).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ entityId: older })]),
    });
    expect((await store.list(fixture.human, { entityType, action: ["filter.two"] })).items).toEqual(
      [expect.objectContaining({ entityId: newer, action: "filter.two" })],
    );
    expect(
      (await store.list(fixture.human, { entityType, actorId: fixture.agent.id })).items,
    ).toEqual([expect.objectContaining({ entityId: newer, actorId: fixture.agent.id })]);

    const newest = all.items.find(({ entityId }) => entityId === newer)!;
    const newestAt = at(new Date(newest.occurredAt));
    expect(
      (
        await store.list(fixture.human, {
          entityType,
          from: at(new Date(newestAt.epochMilliseconds - 1000)),
          to: at(new Date(newestAt.epochMilliseconds + 1000)),
        })
      ).items,
    ).toEqual(expect.arrayContaining([expect.objectContaining({ entityId: newer })]));
    expect(
      (
        await store.list(fixture.human, {
          entityType,
          from: at(new Date(newestAt.epochMilliseconds + 1000)),
        })
      ).items,
    ).toEqual([]);

    await expect(store.list(fixture.human, { project: "NOPE" })).rejects.toMatchObject({
      status: 404,
      detail: "Project not found.",
    });
    await expect(store.list(fixture.human, { project: "FOR" })).rejects.toMatchObject({
      status: 404,
      detail: "Project not found.",
    });
    await expect(
      store.list(fixture.human, {
        from: at(new Date("2026-12-02T10:00:00.000Z")),
        to: at(new Date("2026-12-02T09:00:00.000Z")),
      }),
    ).rejects.toMatchObject({
      status: 400,
      detail: "The audit start must be on or before its end.",
    });
  });

  test("pages through matching records with a stable cursor", async () => {
    const entityType = `AuditPage-${id()}`;
    for (let index = 0; index < 5; index++)
      await store.record(
        fixture.human,
        fields(fixture, {
          entityType,
          entityId: id(),
          action: `page.${index}`,
          summary: `Page row ${index}.`,
        }),
      );
    const first = await store.list(fixture.human, { entityType, limit: 2 });
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();
    const second = await store.list(fixture.human, {
      entityType,
      limit: 2,
      cursor: first.nextCursor!,
    });
    expect(second.items).toHaveLength(2);
    const third = await store.list(fixture.human, {
      entityType,
      limit: 2,
      cursor: second.nextCursor!,
    });
    expect(third.items).toHaveLength(1);
    expect(third.nextCursor).toBeNull();
    const ids = [...first.items, ...second.items, ...third.items].map(({ id: auditId }) => auditId);
    expect(new Set(ids).size).toBe(5);
  });

  test("rolls an audit row back with its caller's transaction", async () => {
    const entityId = id();
    expect(
      await store.rollback(fixture.human, fields(fixture, { entityId, action: "rolled.back" })),
    ).toBe(true);
    expect((await store.list(fixture.human, { entityId })).items).toEqual([]);
  });
}

describe("audit store on a migrated SQLite file", () => {
  auditStoreTests(sqliteStore);
});

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "audit store on a fresh PostgreSQL database",
  () => {
    auditStoreTests(async () =>
      postgresStore(await (await import("./entra-stack")).isolatedDatabase("audit_store")),
    );
  },
);
