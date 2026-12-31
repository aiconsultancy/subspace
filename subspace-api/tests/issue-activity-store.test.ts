import { Database as SqliteReader } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { PgClient } from "@effect/sql-pg";
import { and, eq, sql } from "drizzle-orm";
import { Deferred, Duration, Effect, Exit, Fiber, Option, Queue, type Scope, Stream } from "effect";
import type { Done } from "effect/Cause";
import { Statement } from "effect/sql";
import { Client } from "pg";
import { Database, databaseLayer } from "../src/db";
import { onBackend, SelectedDatabase, type SelectedDatabaseValue } from "../src/db/selected";
import * as sqlite from "../src/db/sqlite-schema";
import {
  openSqlite,
  openReadonlySqlite,
  parseAbsolutePath,
  type SqliteDatabase,
} from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import { CurrentMember } from "../src/identity";
import { addActivity, createComment } from "../src/issues";
import * as postgres from "../src/schema";
import {
  auditAction,
  eventAction,
  issueActivityInput,
} from "../src/stores/issue-activity/activity";
import {
  type IssueActivityPublisher,
  sqliteIssueActivity,
} from "../src/stores/issue-activity/sqlite";
import { postgresRows, sqliteRows } from "../src/stores/fleet-reads/queries";
import { notificationsLayer } from "../src/stores/notifications/layer";
import {
  IssueChangeSource,
  subscribe,
  UpdateHub,
  updateHubLayer,
  type IssueChange,
  type Subscriber,
  type Update,
} from "../src/updates";
import { postgresChangeSourceLayer } from "../src/updates/postgres";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];
type LiveChange = IssueChange & { readonly organisationId: string; readonly projectId: string };

type Project = { readonly id: string; readonly key: string; readonly stateId: string };
type Fixture = {
  readonly org: string;
  readonly otherOrg: string;
  readonly actor: string;
  readonly assignee: string;
  readonly mentioned: string;
  readonly inactive: string;
  readonly stranger: string;
  readonly home: Project;
  readonly other: Project;
  readonly unrelated: Project;
  readonly foreign: Project;
  readonly issue: string;
};

const id = () => crypto.randomUUID();

async function withPostgres<A, E>(
  use: (
    db: PgDb,
    url: string,
  ) => Effect.Effect<A, E, Scope.Scope | PgClient.PgClient | SelectedDatabase>,
): Promise<A> {
  const fixture = await isolatedDatabase("issue_activity");
  try {
    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* Database;
          return yield* use(db, fixture.url);
        }).pipe(Effect.provide(databaseLayer(fixture.url))),
      ),
    );
  } finally {
    await fixture.drop();
  }
}

async function listenPostgres(url: string) {
  const client = new Client({ connectionString: url });
  await client.connect();
  await client.query("LISTEN subspace_issues");
  const notifications: string[] = [];
  client.on("notification", (message) => {
    if (message.channel === "subspace_issues" && message.payload)
      notifications.push(message.payload);
  });
  return {
    async next(within = 2000) {
      const deadline = Date.now() + within;
      while (Date.now() < deadline) {
        const payload = notifications.shift();
        if (payload !== undefined) return payload;
        await Bun.sleep(10);
      }
      return null;
    },
    close: () => client.end(),
  };
}

function seedSqliteProject(
  db: SqliteDatabase,
  organisationId: string,
  leadId: string,
  key: string,
  name: string,
) {
  return Effect.gen(function* () {
    const projectId = id();
    const stateId = id();
    yield* db.insert(sqlite.projects).values({
      id: projectId,
      organisationId,
      key,
      name,
      leadId,
      createdByUserId: leadId,
      defaultStateId: stateId,
    });
    yield* db.insert(sqlite.states).values({
      id: stateId,
      organisationId,
      projectId,
      ...workflowStateNameValues({ name: "Todo" }),
      type: "unstarted",
      position: 1,
      isDefault: true,
    });
    return { id: projectId, key, stateId };
  });
}

function seedSqlite(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const org = id();
    const otherOrg = id();
    yield* db.insert(sqlite.organisations).values([
      { id: org, provider: "dev", externalId: `activity-${org}` },
      { id: otherOrg, provider: "dev", externalId: `activity-${otherOrg}` },
    ]);
    const actor = id();
    const assignee = id();
    const mentioned = id();
    const inactive = id();
    const stranger = id();
    yield* db.insert(sqlite.users).values([
      {
        id: actor,
        organisationId: org,
        subject: `${actor}@example.com`,
        displayName: "Ada Actor",
        role: "admin",
      },
      {
        id: assignee,
        organisationId: org,
        subject: `${assignee}@example.com`,
        displayName: "Bea Assignee",
      },
      {
        id: mentioned,
        organisationId: org,
        subject: `${mentioned}@example.com`,
        displayName: "Cleo Mentioned",
      },
      {
        id: inactive,
        organisationId: org,
        subject: `${inactive}@example.com`,
        displayName: "Ian Inactive",
        active: false,
      },
      {
        id: stranger,
        organisationId: otherOrg,
        subject: `${stranger}@example.com`,
        displayName: "Sam Stranger",
      },
    ]);
    const home = yield* seedSqliteProject(db, org, actor, "HOM", "Home project");
    const other = yield* seedSqliteProject(db, org, actor, "OTH", "Other project");
    const unrelated = yield* seedSqliteProject(db, org, actor, "UNR", "Unrelated project");
    const foreign = yield* seedSqliteProject(db, otherOrg, stranger, "FOR", "Foreign project");
    const issueId = id();
    yield* db.insert(sqlite.issues).values({
      id: issueId,
      organisationId: org,
      projectId: home.id,
      number: 1,
      identifier: `${home.key}-1`,
      ...issueTextValues({ title: "A mentioned issue", summary: "Example summary" }),
      stateId: home.stateId,
      assigneeId: assignee,
      createdById: actor,
    });
    return {
      org,
      otherOrg,
      actor,
      assignee,
      mentioned,
      inactive,
      stranger,
      home,
      other,
      unrelated,
      foreign,
      issue: issueId,
    } satisfies Fixture;
  });
}

function seedPostgresProject(
  db: PgDb,
  organisationId: string,
  leadId: string,
  key: string,
  name: string,
) {
  return Effect.gen(function* () {
    const projectId = id();
    const stateId = id();
    yield* db.insert(postgres.projects).values({
      id: projectId,
      organisationId,
      key,
      name,
      leadId,
      createdByUserId: leadId,
      defaultStateId: stateId,
    });
    yield* db.insert(postgres.states).values({
      id: stateId,
      organisationId,
      projectId,
      name: "Todo",
      type: "unstarted",
      position: 1,
      isDefault: true,
    });
    return { id: projectId, key, stateId };
  });
}

function seedPostgres(db: PgDb) {
  return Effect.gen(function* () {
    const org = id();
    const otherOrg = id();
    yield* db.insert(postgres.organisations).values([
      { id: org, provider: "dev", externalId: `activity-${org}` },
      { id: otherOrg, provider: "dev", externalId: `activity-${otherOrg}` },
    ]);
    const actor = id();
    const assignee = id();
    const mentioned = id();
    const inactive = id();
    const stranger = id();
    yield* db.insert(postgres.users).values([
      {
        id: actor,
        organisationId: org,
        subject: `${actor}@example.com`,
        displayName: "Ada Actor",
        role: "admin",
      },
      {
        id: assignee,
        organisationId: org,
        subject: `${assignee}@example.com`,
        displayName: "Bea Assignee",
      },
      {
        id: mentioned,
        organisationId: org,
        subject: `${mentioned}@example.com`,
        displayName: "Cleo Mentioned",
      },
      {
        id: inactive,
        organisationId: org,
        subject: `${inactive}@example.com`,
        displayName: "Ian Inactive",
        active: false,
      },
      {
        id: stranger,
        organisationId: otherOrg,
        subject: `${stranger}@example.com`,
        displayName: "Sam Stranger",
      },
    ]);
    const home = yield* seedPostgresProject(db, org, actor, "HOM", "Home project");
    const other = yield* seedPostgresProject(db, org, actor, "OTH", "Other project");
    const unrelated = yield* seedPostgresProject(db, org, actor, "UNR", "Unrelated project");
    const foreign = yield* seedPostgresProject(db, otherOrg, stranger, "FOR", "Foreign project");
    const issueId = id();
    yield* db.insert(postgres.issues).values({
      id: issueId,
      organisationId: org,
      projectId: home.id,
      number: 1,
      identifier: `${home.key}-1`,
      title: "A mentioned issue",
      summary: "Example summary",
      stateId: home.stateId,
      assigneeId: assignee,
      createdById: actor,
    });
    return {
      org,
      otherOrg,
      actor,
      assignee,
      mentioned,
      inactive,
      stranger,
      home,
      other,
      unrelated,
      foreign,
      issue: issueId,
    } satisfies Fixture;
  });
}

const actorOf = (
  fixture: Fixture,
  overrides: Partial<{
    id: string | null;
    source?: "rest" | "mcp";
    relayedCrew?: { name: string; model: string } | null;
  }> = {},
) => ({
  organisationId: fixture.org,
  id: fixture.actor,
  source: "rest" as const,
  relayedCrew: null,
  ...overrides,
});

const parseChange = (payload: string) => JSON.parse(payload) as LiveChange;

const changeOf = (queue: Queue.Queue<Update, Done>, within: Duration.Input = "2 seconds") =>
  Queue.take(queue).pipe(
    Effect.timeoutOption(within),
    Effect.map((message) =>
      Option.isSome(message) && message.value !== "accessChanged" ? message.value.data : null,
    ),
  );

async function admit(hub: (typeof UpdateHub)["Service"], subscriber: Subscriber) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const admission = hub.subscribe(subscriber);
    if (admission !== "offline") return admission;
    await Bun.sleep(20);
  }
  return "offline" as const;
}

async function newSubscriber(
  memberId: string,
  organisationId: string,
  projects: readonly string[],
): Promise<Subscriber> {
  const queue = await Effect.runPromise(Queue.dropping<Update, Done>(8));
  return { organisationId, memberId, projects: new Set(projects), accessRevision: 0, queue };
}

const liveReady = 'event: ready\ndata: {"badges":true}\n\n';

function liveFrames(member: (typeof CurrentMember)["Service"], project: Project) {
  return subscribe([project.key], true).pipe(
    Effect.provideService(CurrentMember, member),
    Effect.map(({ body }) => {
      if (body._tag !== "Stream") throw new Error("Expected an event stream.");
      return body.stream.pipe(Stream.decodeText);
    }),
  );
}

function liveMembers(fixture: Fixture) {
  return onBackend({
    postgres: (db) =>
      db.select().from(postgres.users).where(eq(postgres.users.organisationId, fixture.org)),
    sqlite: ({ db }) =>
      db.select().from(sqlite.users).where(eq(sqlite.users.organisationId, fixture.org)),
  }).pipe(
    Effect.map((members) => {
      const member = (id: string): (typeof CurrentMember)["Service"] => ({
        ...members.find((row) => row.id === id)!,
        roleSource: "provisioned",
        tokenGrant: null,
        tokenExpiresAt: Math.floor(Date.now() / 1000) + 60,
      });
      return { author: member(fixture.actor), viewer: member(fixture.assignee) };
    }),
  );
}

function withLiveHub<A, E, R>(
  exercise: (deliver: (payload: string) => Effect.Effect<void>) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const deliveries = yield* Queue.unbounded<string, Done>();
    const online = yield* Deferred.make<void>();
    const source = IssueChangeSource.of({
      open: () =>
        Effect.succeed(
          Stream.fromEffect(Deferred.succeed(online, void 0)).pipe(
            Stream.drain,
            Stream.concat(Stream.fromQueue(deliveries)),
          ),
        ),
    });
    return yield* Deferred.await(online).pipe(
      Effect.andThen(exercise((payload) => Queue.offer(deliveries, payload).pipe(Effect.asVoid))),
      Effect.provide(updateHubLayer({ perUser: 24, total: 32 })),
      Effect.provideService(IssueChangeSource, source),
      Effect.provide(notificationsLayer),
    );
  }).pipe(Effect.timeout("5 seconds"));
}

function withPostgresLive<A, E>(
  exercise: (
    fixture: Fixture,
    notices: Queue.Queue<string>,
  ) => Effect.Effect<A, E, Scope.Scope | SelectedDatabase>,
) {
  return withPostgres((db) =>
    Effect.gen(function* () {
      const fixture = yield* seedPostgres(db);
      const actual = yield* (yield* IssueChangeSource).open();
      const notices = yield* Queue.unbounded<string>();
      yield* Stream.runForEach(actual, (payload) => Queue.offer(notices, payload)).pipe(
        Effect.forkScoped,
      );
      return yield* exercise(fixture, notices);
    }).pipe(Effect.scoped, Effect.provide(postgresChangeSourceLayer())),
  );
}

const sqliteLiveDatabase = (
  db: SqliteDatabase,
  notices: Queue.Queue<string>,
): SelectedDatabaseValue => ({
  backend: "sqlite",
  ...sqliteIssueActivity(db, (payload) => Queue.offer(notices, payload).pipe(Effect.asVoid)),
});

function nextComment(notices: Queue.Queue<string>, fixture: Fixture) {
  return Queue.take(notices).pipe(
    Effect.repeat({
      until: (payload) => {
        const change = parseChange(payload);
        return change.issueId === fixture.issue && change.action === "commentCreated";
      },
    }),
  );
}

function expectComment(frame: string, notice: string) {
  const { auditId } = parseChange(notice);
  expect(auditId).toBeString();
  expect(frame).toStartWith("event: issueChanged\n");
  expect(frame).toContain(`"auditId":"${auditId}"`);
}

const checkLiveAdmission = (
  fixture: Fixture,
  notices: Queue.Queue<string>,
  writer: SelectedDatabaseValue,
) =>
  withLiveHub((deliver) =>
    Effect.gen(function* () {
      const { author } = yield* liveMembers(fixture);
      const hub = yield* UpdateHub;
      const observerQueue = yield* Queue.dropping<Update, Done>(8);
      const observer: Subscriber = {
        organisationId: fixture.org,
        memberId: "observer",
        projects: new Set([fixture.home.id, fixture.other.id]),
        accessRevision: 0,
        queue: observerQueue,
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => expect(hub.subscribe(observer)).toBe("accepted")),
        () => Effect.sync(() => hub.remove(observer)),
      );

      const opening = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const admission = yield* liveFrames(author, fixture.home).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) =>
          // The mode query has established the snapshot before the member query runs.
          statement.compile()[0].includes('from "users"')
            ? Deferred.succeed(opening, void 0).pipe(
                Effect.andThen(Deferred.await(resume)),
                Effect.as(statement),
              )
            : Effect.succeed(statement),
        ),
        Effect.flatMap((frames) => frames.pipe(Stream.take(2), Stream.runCollect)),
        Effect.scoped,
        Effect.forkScoped,
      );
      yield* Deferred.await(opening);
      yield* createComment(author, fixture.issue, { body: "A comment during admission" }).pipe(
        Effect.provideService(SelectedDatabase, writer),
      );
      const notice = yield* nextComment(notices, fixture);
      yield* deliver(
        JSON.stringify({ ...parseChange(notice), projectId: fixture.other.id, auditId: id() }),
      );
      yield* deliver(notice);
      // The hub handled both notices while the opening snapshot was paused.
      expect(yield* Queue.take(observerQueue)).toMatchObject({ projectId: fixture.other.id });
      expect(yield* Queue.take(observerQueue)).toMatchObject({ projectId: fixture.home.id });
      yield* Deferred.succeed(resume, void 0);
      const [ready, frame] = yield* Fiber.join(admission);
      expect(ready).toBe(liveReady);
      expectComment(frame!, notice);
    }).pipe(Effect.scoped),
  );

test("queues a committed project event during SQLite stream admission", () =>
  withSqlite((db, path) =>
    Effect.gen(function* () {
      const fixture = yield* seedSqlite(db);
      const notices = yield* Queue.unbounded<string>();
      const writer = sqliteLiveDatabase(yield* openSqlite(path), notices);
      yield* checkLiveAdmission(fixture, notices, writer).pipe(
        Effect.provideService(SelectedDatabase, sqliteLiveDatabase(db, notices)),
      );
    }),
  ));

test.skipIf(!testDatabase)(
  "queues a committed project event during PostgreSQL stream admission",
  () =>
    withPostgresLive((fixture, notices) =>
      Effect.flatMap(SelectedDatabase, (writer) => checkLiveAdmission(fixture, notices, writer)),
    ),
);

test.skipIf(!testDatabase)(
  "a slow stream rechecks access after another tab delivers the same event",
  () =>
    withPostgresLive((fixture, notices) =>
      withLiveHub((deliver) =>
        Effect.gen(function* () {
          const db = yield* SelectedDatabase;
          if (db.backend !== "postgres") return yield* Effect.die("Expected PostgreSQL.");
          const { author, viewer } = yield* liveMembers(fixture);
          const initiativeId = id();
          yield* db.db.insert(postgres.initiatives).values({
            id: initiativeId,
            organisationId: fixture.org,
            name: "Example initiative",
            ownerId: fixture.actor,
          });
          yield* db.db
            .update(postgres.organisations)
            .set({ initiativeAccessMode: "scoped" })
            .where(eq(postgres.organisations.id, fixture.org));
          yield* db.db
            .update(postgres.projects)
            .set({ initiativeId })
            .where(eq(postgres.projects.id, fixture.home.id));
          yield* db.db.insert(postgres.initiativeMemberships).values({
            organisationId: fixture.org,
            initiativeId,
            userId: fixture.assignee,
            role: "viewer",
          });

          const slow = yield* liveFrames(viewer, fixture.home);
          const fast = yield* liveFrames(viewer, fixture.home);
          yield* createComment(author, fixture.issue, { body: "An example comment" });
          const notice = yield* nextComment(notices, fixture);
          yield* deliver(notice);
          const [, comment] = yield* fast.pipe(Stream.take(2), Stream.runCollect);
          expectComment(comment!, notice);
          // Keep the access notice on the database listener. The slow tab relies on its own read.
          yield* db.db
            .delete(postgres.initiativeMemberships)
            .where(eq(postgres.initiativeMemberships.initiativeId, initiativeId));
          const [ready, frame] = yield* slow.pipe(Stream.take(2), Stream.runCollect);
          expect(ready).toBe(liveReady);
          expect(frame).toBe("event: accessChanged\ndata: null\n\n");
        }).pipe(Effect.scoped),
      ),
    ),
);

const countLiveStatements = (fixture: Fixture, notices: Queue.Queue<string>) =>
  withLiveHub((deliver) =>
    Effect.gen(function* () {
      const selected = yield* SelectedDatabase;
      const { author } = yield* liveMembers(fixture);
      const read =
        selected.backend === "postgres" ? postgresRows(selected.db) : sqliteRows(selected.db);
      const fleetId = id();
      yield* read(sql`insert into fleets (id, organisation_id, slug, name)
        values (${fleetId}, ${fixture.org}, 'example', 'Example fleet')`);
      let statements = 0;
      const count: Statement.Transformer = (statement) =>
        Effect.sync(() => {
          statements++;
          return statement;
        });
      const totals: number[][] = [];
      for (const connections of [1, 5, 20]) {
        yield* Effect.gen(function* () {
          const tabs = yield* Effect.forEach(Array.from({ length: connections }), () =>
            Effect.gen(function* () {
              const frames = yield* Queue.unbounded<string>();
              yield* liveFrames(author, fixture.home).pipe(
                Effect.flatMap((stream) =>
                  Stream.runForEach(stream, (frame) => Queue.offer(frames, frame)),
                ),
                Effect.provideService(Statement.CurrentTransformer, count),
                Effect.scoped,
                Effect.forkScoped,
              );
              expect(yield* Queue.take(frames)).toBe(liveReady);
              return frames;
            }),
          );
          const comment = (body: string) =>
            createComment(author, fixture.issue, { body }).pipe(
              Effect.provideService(Statement.CurrentTransformer, count),
              Effect.andThen(nextComment(notices, fixture)),
            );
          statements = 0;
          const first = yield* comment("An example comment");
          yield* deliver(first);
          for (const frames of tabs) expectComment(yield* Queue.take(frames), first);
          const commentStatements = statements;

          statements = 0;
          yield* deliver(JSON.stringify({ organisationId: fixture.org, inboxUserId: author.id }));
          for (const frames of tabs)
            expect(yield* Queue.take(frames)).toStartWith("event: notificationsChanged\n");
          const inboxStatements = statements;

          statements = 0;
          yield* deliver(JSON.stringify({ organisationId: fixture.org, fleetId }));
          for (const frames of tabs)
            expect(yield* Queue.take(frames)).toBe(
              `event: channelStatusChanged\ndata: {"fleetId":"${fleetId}","count":0}\n\n`,
            );
          totals.push([commentStatements, inboxStatements, statements]);

          if (connections === 5) {
            const second = yield* comment("The first of two queued comments");
            const third = yield* comment("The second of two queued comments");
            expect(parseChange(second).auditId).not.toBe(parseChange(third).auditId);
            yield* deliver(second);
            yield* deliver(third);
            for (const frames of tabs) {
              expectComment(yield* Queue.take(frames), second);
              expectComment(yield* Queue.take(frames), third);
            }
          }
        }).pipe(Effect.scoped);
      }
      return totals;
    }),
  );

function expectSharedStatements(totals: number[][], shareComments: boolean) {
  const [one, five, twenty] = totals;
  expect(five!.slice(1)).toEqual(one!.slice(1));
  expect(twenty!.slice(1)).toEqual(one!.slice(1));
  const comment = one![0]!;
  expect(five![0]).toBe(comment + (shareComments ? 0 : 4));
  expect(twenty![0]).toBe(comment + (shareComments ? 0 : 19));
}

test.skipIf(!testDatabase)(
  "shares PostgreSQL comment and badge reads across a member's streams",
  async () => expectSharedStatements(await withPostgresLive(countLiveStatements), true),
);

test("shares SQLite badge reads across a member's streams", async () => {
  const totals = await withSqlite((db) =>
    Effect.gen(function* () {
      const fixture = yield* seedSqlite(db);
      const notices = yield* Queue.unbounded<string>();
      return yield* countLiveStatements(fixture, notices).pipe(
        Effect.provideService(SelectedDatabase, sqliteLiveDatabase(db, notices)),
      );
    }),
  );
  expectSharedStatements(totals, false);
});

describe("the shared issue activity input", () => {
  test("keeps the actor, source and relay conversion in one place", () => {
    const relay = { name: "Example crew member", model: "example-model" };
    const activity = issueActivityInput(
      { organisationId: "org", id: "actor", source: "mcp", relayedCrew: relay },
      "issue",
      "comment.created",
      { commentId: "comment" },
    );
    expect(activity).toEqual({
      organisationId: "org",
      issueId: "issue",
      actorId: "actor",
      source: "mcp",
      kind: "comment.created",
      relayedCrew: relay,
      data: { commentId: "comment" },
    });
  });

  test("treats a missing actor as an integration and defaults to rest", () => {
    const integration = issueActivityInput(
      { organisationId: "org", id: null, source: "mcp" },
      "issue",
      "issue.created",
    );
    expect(integration).toMatchObject({ actorId: null, source: "github", data: {} });
    expect(
      issueActivityInput({ organisationId: "org", id: "actor" }, "issue", "issue.created"),
    ).toMatchObject({ actorId: "actor", source: "rest" });
  });

  test("falls back for prototype keys in the action maps", () => {
    const activity = issueActivityInput(
      { organisationId: "org", id: null },
      "issue",
      "constructor",
    );
    expect(auditAction(activity)).toBe("constructor");
    expect(auditAction({ ...activity, kind: "hasOwnProperty" })).toBe("hasOwnProperty");
    expect(eventAction("constructor")).toBe("issueUpdated");
    expect(eventAction("toString")).toBe("issueUpdated");
  });
});

describe("the SQLite issue activity store", () => {
  test("records the issue write, audit, inbox and scoped post-commit events", async () => {
    await withSqlite((db, path) =>
      Effect.gen(function* () {
        const fixture = yield* seedSqlite(db);
        const events: { readonly change: LiveChange; readonly auditVisible: number }[] = [];
        const publish: IssueActivityPublisher = (payload) =>
          Effect.sync(() => {
            const reader = new SqliteReader(path, { readonly: true });
            try {
              const row = reader
                .query<{ n: number }, []>("SELECT count(*) AS n FROM audit_logs")
                .get();
              events.push({ change: parseChange(payload), auditVisible: row?.n ?? 0 });
            } finally {
              reader.close();
            }
          });

        const issueActivity = sqliteIssueActivity(db, publish);
        const result = yield* issueActivity.withIssueActivity((tx, append) =>
          Effect.gen(function* () {
            yield* tx
              .update(sqlite.issues)
              .set({ version: 2, updatedAt: new Date() })
              .where(
                and(
                  eq(sqlite.issues.organisationId, fixture.org),
                  eq(sqlite.issues.id, fixture.issue),
                ),
              );
            return yield* append(
              issueActivityInput(
                actorOf(fixture, {
                  source: "mcp",
                  relayedCrew: { name: "Example crew member", model: "example-model" },
                }),
                fixture.issue,
                "issue.created",
                {
                  previousAssigneeId: null,
                  mentionUserIds: [
                    fixture.mentioned,
                    fixture.inactive,
                    fixture.stranger,
                    fixture.actor,
                  ],
                },
              ),
            );
          }),
        );

        const [issue] = yield* db
          .select({ version: sqlite.issues.version })
          .from(sqlite.issues)
          .where(eq(sqlite.issues.id, fixture.issue));
        expect(issue?.version).toBe(2);

        const [activity] = yield* db
          .select()
          .from(sqlite.issueActivity)
          .where(eq(sqlite.issueActivity.issueId, fixture.issue));
        expect(activity).toMatchObject({
          organisationId: fixture.org,
          issueId: fixture.issue,
          actorId: fixture.actor,
          source: "mcp",
          kind: "issue.created",
          data: {
            mentionUserIds: [fixture.mentioned, fixture.inactive, fixture.stranger, fixture.actor],
            relayedCrew: { name: "Example crew member", model: "example-model" },
          },
        });

        const audits = yield* db
          .select()
          .from(sqlite.auditLogs)
          .where(eq(sqlite.auditLogs.organisationId, fixture.org));
        expect(audits).toHaveLength(1);
        expect(audits[0]).toMatchObject({
          id: activity?.id,
          organisationId: fixture.org,
          occurredAt: activity?.createdAt,
          action: "issueCreated",
          actorType: "human",
          actorId: fixture.actor,
          actorDisplayName: "Ada Actor",
          actorRank: null,
          source: "mcp",
          entityType: "Issue",
          entityId: fixture.issue,
          projectId: fixture.home.id,
          summary: "issue.created",
        });
        expect(audits[0]?.changes).toMatchObject({
          relayedCrew: { name: "Example crew member", model: "example-model" },
        });

        const subscriptions = yield* db
          .select({ userId: sqlite.issueSubscriptions.userId })
          .from(sqlite.issueSubscriptions)
          .where(eq(sqlite.issueSubscriptions.issueId, fixture.issue));
        expect(new Set(subscriptions.map(({ userId }) => userId))).toEqual(
          new Set([fixture.actor, fixture.assignee]),
        );

        const notifications = yield* db
          .select()
          .from(sqlite.issueNotifications)
          .where(eq(sqlite.issueNotifications.issueId, fixture.issue));
        expect(notifications).toHaveLength(2);
        expect(notifications.find(({ type }) => type === "issueAssigned")).toMatchObject({
          userId: fixture.assignee,
          actorUserId: fixture.actor,
          changeId: activity?.id,
          body: "Ada Actor assigned you an issue.",
        });
        expect(notifications.find(({ type }) => type === "mentioned")).toMatchObject({
          organisationId: fixture.org,
          userId: fixture.mentioned,
          issueId: fixture.issue,
          projectId: fixture.home.id,
          commentId: null,
          actorUserId: fixture.actor,
          changeId: activity?.id,
          type: "mentioned",
          title: "A mentioned issue",
          body: "Ada Actor mentioned you.",
        });

        expect(events).toHaveLength(3);
        expect(
          events.filter(({ change }) => "inboxUserId" in change).map(({ change }) => change),
        ).toEqual(
          expect.arrayContaining([
            { organisationId: fixture.org, inboxUserId: fixture.mentioned },
            { organisationId: fixture.org, inboxUserId: fixture.assignee },
          ]),
        );
        const [issueEvent] = events.filter(({ change }) => "issueId" in change);
        expect(issueEvent?.auditVisible).toBe(1);
        expect(issueEvent?.change).toMatchObject({
          organisationId: fixture.org,
          projectId: fixture.home.id,
          projectKey: "HOM",
          issueId: fixture.issue,
          identifier: "HOM-1",
          parentIdentifier: null,
          version: 2,
          auditId: activity?.id,
          action: "issueCreated",
          actorType: "human",
        });
        expect(issueEvent?.change.occurredAt).toBe(activity!.createdAt.toISOString());
        expect(result.payloads.map(parseChange)).toEqual([issueEvent!.change]);
        expect(result.activityId).toBe(activity!.id);
      }),
    );
  }, 20000);

  test("uses mention precedence, active users and distinct audit and event actions", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const fixture = yield* seedSqlite(db);
        const events: string[] = [];
        const publish: IssueActivityPublisher = (payload) =>
          Effect.sync(() => {
            events.push(payload);
          });
        const issueActivity = sqliteIssueActivity(db, publish);
        yield* issueActivity.withIssueActivity((_transaction, append) =>
          append(
            issueActivityInput(actorOf(fixture), fixture.issue, "issue.created", {
              mentionUserIds: [],
              previousAssigneeId: null,
            }),
          ),
        );
        yield* issueActivity.withIssueActivity((_transaction, append) =>
          append(
            issueActivityInput(actorOf(fixture), fixture.issue, "comment.created", {
              commentId: id(),
              mentionUserIds: [fixture.assignee],
            }),
          ),
        );
        yield* issueActivity.withIssueActivity((_transaction, append) =>
          append(issueActivityInput(actorOf(fixture), fixture.issue, "issue.state-derived")),
        );
        yield* db
          .update(sqlite.issueSubscriptions)
          .set({ subscribed: false })
          .where(
            and(
              eq(sqlite.issueSubscriptions.organisationId, fixture.org),
              eq(sqlite.issueSubscriptions.issueId, fixture.issue),
              eq(sqlite.issueSubscriptions.userId, fixture.assignee),
            ),
          );
        yield* issueActivity.withIssueActivity((_transaction, append) =>
          append(issueActivityInput(actorOf(fixture), fixture.issue, "issue.state-derived")),
        );

        const audits = yield* db
          .select({ action: sqlite.auditLogs.action, summary: sqlite.auditLogs.summary })
          .from(sqlite.auditLogs)
          .where(eq(sqlite.auditLogs.organisationId, fixture.org));
        expect(
          audits
            .map(({ action, summary }) => `${summary}:${action}`)
            .sort((left, right) => left.localeCompare(right)),
        ).toEqual(
          [
            "issue.created:issueCreated",
            "comment.created:issueCommentAdded",
            "issue.state-derived:issueStatusChanged",
            "issue.state-derived:issueStatusChanged",
          ].sort((left, right) => left.localeCompare(right)),
        );

        const notifications = yield* db
          .select({
            userId: sqlite.issueNotifications.userId,
            type: sqlite.issueNotifications.type,
            body: sqlite.issueNotifications.body,
          })
          .from(sqlite.issueNotifications)
          .where(eq(sqlite.issueNotifications.organisationId, fixture.org));
        expect(notifications.sort((left, right) => left.type.localeCompare(right.type))).toEqual([
          {
            userId: fixture.assignee,
            type: "issueAssigned",
            body: "Ada Actor assigned you an issue.",
          },
          {
            userId: fixture.assignee,
            type: "issueStateChanged",
            body: "Ada Actor changed the state of an issue you follow.",
          },
          {
            userId: fixture.assignee,
            type: "mentioned",
            body: "Ada Actor mentioned you.",
          },
        ]);

        const notices: unknown[] = events
          .map(parseChange)
          .filter((event) => "inboxUserId" in event);
        expect(notices).toEqual(
          notifications.map(({ userId }) => ({ organisationId: fixture.org, inboxUserId: userId })),
        );
        const changes = events.map(parseChange).filter((event) => "issueId" in event);
        expect(changes.map(({ action }) => action)).toEqual([
          "issueCreated",
          "commentCreated",
          "issueUpdated",
          "issueUpdated",
        ]);
      }),
    );
  }, 20000);

  test("an actorless assignment subscribes the assignee without an assignment notice", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const fixture = yield* seedSqlite(db);
        const issueActivity = sqliteIssueActivity(db, () => Effect.void);
        yield* issueActivity.withIssueActivity((_transaction, append) =>
          append(
            issueActivityInput(
              { organisationId: fixture.org, id: null, source: "mcp" },
              fixture.issue,
              "issue.changed",
              { previousAssigneeId: null },
            ),
          ),
        );
        const [audit] = yield* db
          .select()
          .from(sqlite.auditLogs)
          .where(eq(sqlite.auditLogs.organisationId, fixture.org));
        expect(audit).toMatchObject({
          action: "issueStatusChanged",
          actorType: "integration",
          actorId: null,
          actorDisplayName: "GitHub",
          actorRank: null,
          source: "github",
        });
        const subscriptions = yield* db
          .select({ userId: sqlite.issueSubscriptions.userId })
          .from(sqlite.issueSubscriptions)
          .where(eq(sqlite.issueSubscriptions.issueId, fixture.issue));
        expect(subscriptions.map(({ userId }) => userId)).toEqual([fixture.assignee]);
        const notifications = yield* db
          .select()
          .from(sqlite.issueNotifications)
          .where(eq(sqlite.issueNotifications.organisationId, fixture.org));
        expect(notifications).toHaveLength(1);
        expect(notifications[0]).toMatchObject({
          userId: fixture.assignee,
          type: "issueStateChanged",
          body: "GitHub changed the state of an issue you follow.",
        });
      }),
    );
  }, 20000);

  test("an assignee field alone creates neither a subscription nor an assignment notice", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const fixture = yield* seedSqlite(db);
        const issueActivity = sqliteIssueActivity(db, () => Effect.void);
        yield* issueActivity.withIssueActivity((_transaction, append) =>
          append(
            issueActivityInput(actorOf(fixture), fixture.issue, "issue.changed", {
              fields: ["assigneeId"],
              previousStateId: undefined,
            }),
          ),
        );
        const subscriptions = yield* db
          .select({ userId: sqlite.issueSubscriptions.userId })
          .from(sqlite.issueSubscriptions)
          .where(eq(sqlite.issueSubscriptions.issueId, fixture.issue));
        expect(subscriptions).toEqual([]);
        expect(
          yield* db
            .select()
            .from(sqlite.issueNotifications)
            .where(eq(sqlite.issueNotifications.issueId, fixture.issue)),
        ).toEqual([]);
        const [audit] = yield* db
          .select({ action: sqlite.auditLogs.action })
          .from(sqlite.auditLogs)
          .where(eq(sqlite.auditLogs.organisationId, fixture.org));
        expect(audit).toEqual({ action: "issueUpdated" });
      }),
    );
  }, 20000);

  test("batches a large subscription fanout within the same transaction", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const fixture = yield* seedSqlite(db);
        const recipients = Array.from({ length: 450 }, () => id());
        for (let start = 0; start < recipients.length; start += 100) {
          const batch = recipients.slice(start, start + 100);
          yield* db.insert(sqlite.users).values(
            batch.map((userId, index) => ({
              id: userId,
              organisationId: fixture.org,
              subject: `${userId}@example.com`,
              displayName: `Fan ${start + index}`,
            })),
          );
          yield* db.insert(sqlite.issueSubscriptions).values(
            batch.map((userId) => ({
              organisationId: fixture.org,
              issueId: fixture.issue,
              userId,
            })),
          );
        }
        const issueActivity = sqliteIssueActivity(db, () => Effect.void);
        yield* issueActivity.withIssueActivity((_transaction, append) =>
          append(issueActivityInput(actorOf(fixture), fixture.issue, "issue.state-derived")),
        );
        const notifications = yield* db
          .select({ userId: sqlite.issueNotifications.userId })
          .from(sqlite.issueNotifications)
          .where(eq(sqlite.issueNotifications.issueId, fixture.issue));
        expect(notifications).toHaveLength(recipients.length);
        expect(new Set(notifications.map(({ userId }) => userId)).size).toBe(recipients.length);
        expect(notifications.some(({ userId }) => userId === fixture.actor)).toBe(false);
      }),
    );
  }, 30000);

  test("publishes an issue move to both projects and only selected scopes", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const fixture = yield* seedSqlite(db);
        const queue = yield* Queue.unbounded<string, Done>();
        const source = IssueChangeSource.of({
          open: () => Effect.succeed(Stream.fromQueue(queue)),
        });
        return yield* Effect.gen(function* () {
          const hub = yield* UpdateHub;
          const destination = yield* Effect.promise(() =>
            newSubscriber("destination", fixture.org, [fixture.other.id]),
          );
          const origin = yield* Effect.promise(() =>
            newSubscriber("origin", fixture.org, [fixture.home.id]),
          );
          const unrelated = yield* Effect.promise(() =>
            newSubscriber("unrelated", fixture.org, [fixture.unrelated.id]),
          );
          const foreign = yield* Effect.promise(() =>
            newSubscriber("foreign", fixture.otherOrg, [fixture.other.id]),
          );
          expect(yield* Effect.promise(() => admit(hub, destination))).toBe("accepted");
          expect(yield* Effect.promise(() => admit(hub, origin))).toBe("accepted");
          expect(yield* Effect.promise(() => admit(hub, unrelated))).toBe("accepted");
          expect(yield* Effect.promise(() => admit(hub, foreign))).toBe("accepted");

          const issueActivity = sqliteIssueActivity(db, (payload) =>
            Queue.offer(queue, payload).pipe(Effect.asVoid),
          );
          const result = yield* issueActivity.withIssueActivity((tx, append) =>
            Effect.gen(function* () {
              yield* tx
                .update(sqlite.issues)
                .set({
                  projectId: fixture.other.id,
                  stateId: fixture.other.stateId,
                  identifier: "OTH-1",
                  number: 1,
                  version: 2,
                  updatedAt: new Date(),
                })
                .where(
                  and(
                    eq(sqlite.issues.organisationId, fixture.org),
                    eq(sqlite.issues.id, fixture.issue),
                  ),
                );
              return yield* append(
                issueActivityInput(actorOf(fixture), fixture.issue, "issue.moved", {
                  oldIdentifier: "HOM-1",
                  newIdentifier: "OTH-1",
                  sourceProjectId: fixture.home.id,
                  previousStateId: fixture.home.stateId,
                  mentionUserIds: [fixture.assignee],
                }),
              );
            }),
          );
          expect(result.payloads.map(parseChange)).toMatchObject([
            { projectId: fixture.other.id, projectKey: "OTH", action: "issueMoved" },
            { projectId: fixture.home.id, projectKey: "HOM", action: "issueMoved" },
          ]);
          expect(
            yield* db
              .select()
              .from(sqlite.issueSubscriptions)
              .where(eq(sqlite.issueSubscriptions.issueId, fixture.issue)),
          ).toEqual([]);
          expect(
            yield* db
              .select()
              .from(sqlite.issueNotifications)
              .where(eq(sqlite.issueNotifications.issueId, fixture.issue)),
          ).toEqual([]);

          const atDestination = yield* changeOf(destination.queue);
          const atOrigin = yield* changeOf(origin.queue);
          expect(atDestination).toMatchObject({
            identifier: "OTH-1",
            action: "issueMoved",
            projectKey: "OTH",
          });
          expect(atOrigin).toMatchObject({
            identifier: "OTH-1",
            action: "issueMoved",
            projectKey: "HOM",
          });
          expect(yield* changeOf(unrelated.queue, "50 millis")).toBeNull();
          expect(yield* changeOf(foreign.queue, "50 millis")).toBeNull();

          yield* Effect.sync(() => hub.remove(destination));
          yield* Effect.sync(() => hub.remove(origin));
          yield* Effect.sync(() => hub.remove(unrelated));
          yield* Effect.sync(() => hub.remove(foreign));
        }).pipe(
          Effect.provide(updateHubLayer({ perUser: 4, total: 8 })),
          Effect.provideService(IssueChangeSource, source),
        );
      }),
    );
  }, 20000);

  test("rolls back the issue, derived rows and event together", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const fixture = yield* seedSqlite(db);
        const published: string[] = [];
        const issueActivity = sqliteIssueActivity(db, (payload) =>
          Effect.sync(() => {
            published.push(payload);
          }),
        );
        const outcome = yield* Effect.exit(
          issueActivity.withIssueActivity((tx, append) =>
            Effect.gen(function* () {
              yield* tx
                .update(sqlite.issues)
                .set({ version: 2 })
                .where(eq(sqlite.issues.id, fixture.issue));
              yield* append(
                issueActivityInput(actorOf(fixture), fixture.issue, "issue.created", {
                  mentionUserIds: [fixture.mentioned],
                }),
              );
              return yield* Effect.fail("roll back");
            }),
          ),
        );
        expect(Exit.isFailure(outcome)).toBe(true);
        expect(published).toEqual([]);
        const [issue] = yield* db
          .select({ version: sqlite.issues.version })
          .from(sqlite.issues)
          .where(eq(sqlite.issues.id, fixture.issue));
        expect(issue?.version).toBe(1);
        expect(
          yield* db
            .select()
            .from(sqlite.issueActivity)
            .where(eq(sqlite.issueActivity.issueId, fixture.issue)),
        ).toEqual([]);
        expect(
          yield* db
            .select()
            .from(sqlite.auditLogs)
            .where(eq(sqlite.auditLogs.organisationId, fixture.org)),
        ).toEqual([]);
        expect(
          yield* db
            .select()
            .from(sqlite.issueSubscriptions)
            .where(eq(sqlite.issueSubscriptions.issueId, fixture.issue)),
        ).toEqual([]);
        expect(
          yield* db
            .select()
            .from(sqlite.issueNotifications)
            .where(eq(sqlite.issueNotifications.issueId, fixture.issue)),
        ).toEqual([]);
      }),
    );
  }, 20000);

  test("an append callback cannot write after its issue transaction has closed", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const fixture = yield* seedSqlite(db);
        const published: string[] = [];
        const issueActivity = sqliteIssueActivity(db, (payload) =>
          Effect.sync(() => {
            published.push(payload);
          }),
        );
        const append = yield* issueActivity.withIssueActivity((_, append) =>
          Effect.succeed(append),
        );
        const escaped = yield* Effect.exit(
          append(issueActivityInput(actorOf(fixture), fixture.issue, "issue.created")),
        );
        expect(Exit.isFailure(escaped)).toBe(true);
        expect(published).toEqual([]);
        expect(
          yield* db
            .select()
            .from(sqlite.issueActivity)
            .where(eq(sqlite.issueActivity.issueId, fixture.issue)),
        ).toEqual([]);
      }),
    );
  });

  test("a detached append cannot reuse a committed transaction context", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const fixture = yield* seedSqlite(db);
        const committed = yield* Deferred.make<void>();
        const published: string[] = [];
        const issueActivity = sqliteIssueActivity(db, (payload) =>
          Effect.sync(() => void published.push(payload)),
        );
        const fiber = yield* issueActivity.withIssueActivity((_, append) =>
          Effect.forkDetach(
            Effect.andThen(
              Deferred.await(committed),
              append(issueActivityInput(actorOf(fixture), fixture.issue, "issue.created")),
            ),
          ),
        );
        yield* Deferred.succeed(committed, undefined);
        expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true);
        expect(published).toEqual([]);
        expect(
          yield* db
            .select()
            .from(sqlite.issueActivity)
            .where(eq(sqlite.issueActivity.issueId, fixture.issue)),
        ).toEqual([]);
      }),
    );
  });

  test("reads a snapshot while a competing writer commits", async () => {
    await withSqlite((db, path) =>
      Effect.gen(function* () {
        const fixture = yield* seedSqlite(db);
        yield* db.run(sql`PRAGMA journal_mode = WAL`);
        const reader = yield* openReadonlySqlite(yield* parseAbsolutePath(path));
        const reading = yield* Deferred.make<void>();
        const written = yield* Deferred.make<void>();
        const readerFiber = yield* Effect.forkChild(
          reader.withTransaction(
            Effect.gen(function* () {
              const before = yield* reader<{ readonly version: number }>`
                SELECT version FROM issues WHERE id = ${fixture.issue}
              `;
              yield* Deferred.succeed(reading, void 0);
              yield* Deferred.await(written);
              const after = yield* reader<{ readonly version: number }>`
                SELECT version FROM issues WHERE id = ${fixture.issue}
              `;
              return { before: before[0]?.version, after: after[0]?.version };
            }),
          ),
        );
        yield* Deferred.await(reading);
        const issueActivity = sqliteIssueActivity(db, () => Effect.void);
        yield* issueActivity.withIssueActivity((tx, append) =>
          Effect.gen(function* () {
            yield* tx
              .update(sqlite.issues)
              .set({ version: 2, updatedAt: new Date() })
              .where(eq(sqlite.issues.id, fixture.issue));
            yield* append(
              issueActivityInput(actorOf(fixture), fixture.issue, "issue.changed", {
                previousStateId: fixture.home.stateId,
                stateId: fixture.other.stateId,
              }),
            );
          }),
        );
        yield* Deferred.succeed(written, void 0);
        expect(yield* Fiber.join(readerFiber)).toEqual({ before: 1, after: 1 });
        const [fresh] = yield* db
          .select({ version: sqlite.issues.version })
          .from(sqlite.issues)
          .where(eq(sqlite.issues.id, fixture.issue));
        expect(fresh?.version).toBe(2);
      }),
    );
  }, 20000);
});

describe.skipIf(!testDatabase)("the PostgreSQL issue activity path", () => {
  test("addActivity keeps the audit, inbox and post-commit event behaviour", async () => {
    await withPostgres((db, url) =>
      Effect.gen(function* () {
        const fixture = yield* seedPostgres(db);
        const listener = yield* Effect.acquireRelease(
          Effect.promise(() => listenPostgres(url)),
          (resource) => Effect.promise(() => resource.close()),
        );
        yield* db.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx
              .update(postgres.issues)
              .set({ version: 2, updatedAt: new Date() })
              .where(
                and(
                  eq(postgres.issues.organisationId, fixture.org),
                  eq(postgres.issues.id, fixture.issue),
                ),
              );
            yield* addActivity(
              tx,
              actorOf(fixture, {
                source: "mcp",
                relayedCrew: { name: "Example crew member", model: "example-model" },
              }),
              fixture.issue,
              "issue.created",
              {
                previousAssigneeId: null,
                mentionUserIds: [
                  fixture.mentioned,
                  fixture.inactive,
                  fixture.stranger,
                  fixture.actor,
                ],
              },
            );
          }),
        );

        const [activity] = yield* db
          .select()
          .from(postgres.issueActivity)
          .where(eq(postgres.issueActivity.issueId, fixture.issue));
        expect(activity).toMatchObject({
          actorId: fixture.actor,
          source: "mcp",
          kind: "issue.created",
        });

        const audits = yield* db
          .select()
          .from(postgres.auditLogs)
          .where(eq(postgres.auditLogs.organisationId, fixture.org));
        expect(audits).toHaveLength(1);
        expect(audits[0]).toMatchObject({
          id: activity?.id,
          action: "issueCreated",
          actorType: "human",
          actorId: fixture.actor,
          actorDisplayName: "Ada Actor",
          actorRank: null,
          source: "mcp",
          entityType: "Issue",
          entityId: fixture.issue,
          projectId: fixture.home.id,
          summary: "issue.created",
        });
        expect(audits[0]?.changes).toMatchObject({
          relayedCrew: { name: "Example crew member", model: "example-model" },
        });

        const subscriptions = yield* db
          .select({ userId: postgres.issueSubscriptions.userId })
          .from(postgres.issueSubscriptions)
          .where(eq(postgres.issueSubscriptions.issueId, fixture.issue));
        expect(new Set(subscriptions.map(({ userId }) => userId))).toEqual(
          new Set([fixture.actor, fixture.assignee]),
        );

        const notifications = yield* db
          .select()
          .from(postgres.issueNotifications)
          .where(eq(postgres.issueNotifications.issueId, fixture.issue));
        expect(notifications).toHaveLength(2);
        expect(notifications.find(({ type }) => type === "issueAssigned")).toMatchObject({
          userId: fixture.assignee,
          actorUserId: fixture.actor,
          changeId: activity?.id,
          body: "Ada Actor assigned you an issue.",
        });
        expect(notifications.find(({ type }) => type === "mentioned")).toMatchObject({
          userId: fixture.mentioned,
          type: "mentioned",
          title: "A mentioned issue",
          body: "Ada Actor mentioned you.",
          actorUserId: fixture.actor,
          changeId: activity?.id,
        });

        const messages = yield* Effect.forEach([1, 2, 3], () =>
          Effect.promise(() => listener.next()),
        );
        const events = messages.map((message) => parseChange(message!));
        expect(events).toEqual(
          expect.arrayContaining([
            { organisationId: fixture.org, inboxUserId: fixture.assignee },
            { organisationId: fixture.org, inboxUserId: fixture.mentioned },
          ]),
        );
        expect(events.find((event) => "issueId" in event)).toMatchObject({
          organisationId: fixture.org,
          projectId: fixture.home.id,
          projectKey: "HOM",
          issueId: fixture.issue,
          identifier: "HOM-1",
          version: 2,
          auditId: activity?.id,
          action: "issueCreated",
          actorType: "human",
        });
      }),
    );
  }, 20000);

  test("an assignee field alone creates neither a subscription nor an assignment notice", async () => {
    await withPostgres((db) =>
      Effect.gen(function* () {
        const fixture = yield* seedPostgres(db);
        yield* db.transaction((tx) =>
          addActivity(tx, actorOf(fixture), fixture.issue, "issue.changed", {
            fields: ["assigneeId"],
            previousStateId: undefined,
          }),
        );
        const subscriptions = yield* db
          .select({ userId: postgres.issueSubscriptions.userId })
          .from(postgres.issueSubscriptions)
          .where(eq(postgres.issueSubscriptions.issueId, fixture.issue));
        expect(subscriptions).toEqual([]);
        expect(
          yield* db
            .select()
            .from(postgres.issueNotifications)
            .where(eq(postgres.issueNotifications.issueId, fixture.issue)),
        ).toEqual([]);
        const [audit] = yield* db
          .select({ action: postgres.auditLogs.action })
          .from(postgres.auditLogs)
          .where(eq(postgres.auditLogs.organisationId, fixture.org));
        expect(audit).toEqual({ action: "issueUpdated" });
      }),
    );
  }, 20000);

  test("an actorless assignment subscribes the assignee without an assignment notice", async () => {
    await withPostgres((db) =>
      Effect.gen(function* () {
        const fixture = yield* seedPostgres(db);
        yield* db.transaction((tx) =>
          addActivity(
            tx,
            { organisationId: fixture.org, id: null },
            fixture.issue,
            "issue.changed",
            {
              previousAssigneeId: null,
            },
          ),
        );
        const notifications = yield* db
          .select({
            type: postgres.issueNotifications.type,
            userId: postgres.issueNotifications.userId,
          })
          .from(postgres.issueNotifications)
          .where(eq(postgres.issueNotifications.issueId, fixture.issue));
        expect(notifications).toEqual([{ userId: fixture.assignee, type: "issueStateChanged" }]);
      }),
    );
  }, 20000);

  test("an issue move notifies both projects", async () => {
    await withPostgres((db, url) =>
      Effect.gen(function* () {
        const fixture = yield* seedPostgres(db);
        const listener = yield* Effect.acquireRelease(
          Effect.promise(() => listenPostgres(url)),
          (resource) => Effect.promise(() => resource.close()),
        );
        yield* db.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx
              .update(postgres.issues)
              .set({
                projectId: fixture.other.id,
                stateId: fixture.other.stateId,
                identifier: "OTH-1",
                number: 1,
                version: 2,
                updatedAt: new Date(),
              })
              .where(eq(postgres.issues.id, fixture.issue));
            yield* addActivity(tx, actorOf(fixture), fixture.issue, "issue.moved", {
              oldIdentifier: "HOM-1",
              newIdentifier: "OTH-1",
              sourceProjectId: fixture.home.id,
            });
          }),
        );
        const destination = yield* Effect.promise(() => listener.next());
        const origin = yield* Effect.promise(() => listener.next());
        expect(destination === null ? null : parseChange(destination)).toMatchObject({
          projectId: fixture.other.id,
          projectKey: "OTH",
          action: "issueMoved",
        });
        expect(origin === null ? null : parseChange(origin)).toMatchObject({
          projectId: fixture.home.id,
          projectKey: "HOM",
          action: "issueMoved",
        });
        const audits = yield* db
          .select({ action: postgres.auditLogs.action })
          .from(postgres.auditLogs)
          .where(eq(postgres.auditLogs.organisationId, fixture.org));
        expect(audits).toEqual([{ action: "issueMoved" }]);
      }),
    );
  }, 20000);

  test("rolls activity and trigger records back without notifying", async () => {
    await withPostgres((db, url) =>
      Effect.gen(function* () {
        const fixture = yield* seedPostgres(db);
        const listener = yield* Effect.acquireRelease(
          Effect.promise(() => listenPostgres(url)),
          (resource) => Effect.promise(() => resource.close()),
        );
        const outcome = yield* Effect.exit(
          db.transaction((tx) =>
            Effect.gen(function* () {
              yield* tx
                .update(postgres.issues)
                .set({ version: 2 })
                .where(eq(postgres.issues.id, fixture.issue));
              yield* addActivity(tx, actorOf(fixture), fixture.issue, "issue.created", {
                mentionUserIds: [fixture.mentioned],
              });
              return yield* Effect.fail("roll back");
            }),
          ),
        );
        expect(Exit.isFailure(outcome)).toBe(true);
        expect(
          yield* db
            .select()
            .from(postgres.issueActivity)
            .where(eq(postgres.issueActivity.issueId, fixture.issue)),
        ).toEqual([]);
        expect(
          yield* db
            .select()
            .from(postgres.auditLogs)
            .where(eq(postgres.auditLogs.organisationId, fixture.org)),
        ).toEqual([]);
        expect(
          yield* db
            .select()
            .from(postgres.issueSubscriptions)
            .where(eq(postgres.issueSubscriptions.issueId, fixture.issue)),
        ).toEqual([]);
        expect(
          yield* db
            .select()
            .from(postgres.issueNotifications)
            .where(eq(postgres.issueNotifications.issueId, fixture.issue)),
        ).toEqual([]);
        expect(yield* Effect.promise(() => listener.next(100))).toBeNull();
      }),
    );
  }, 20000);

  test("repeatable reads keep their snapshot while another transaction updates the row", async () => {
    await withPostgres((db) =>
      Effect.gen(function* () {
        const fixture = yield* seedPostgres(db);
        const reading = yield* Deferred.make<void>();
        const written = yield* Deferred.make<void>();
        const reader = yield* Effect.forkChild(
          db.transaction(
            (tx) =>
              Effect.gen(function* () {
                const before = yield* tx
                  .select({ version: postgres.issues.version })
                  .from(postgres.issues)
                  .where(eq(postgres.issues.id, fixture.issue));
                yield* Deferred.succeed(reading, void 0);
                yield* Deferred.await(written);
                const after = yield* tx
                  .select({ version: postgres.issues.version })
                  .from(postgres.issues)
                  .where(eq(postgres.issues.id, fixture.issue));
                return { before: before[0]?.version, after: after[0]?.version };
              }),
            { isolationLevel: "repeatable read", accessMode: "read only" },
          ),
        );
        yield* Deferred.await(reading);
        yield* db.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx
              .update(postgres.issues)
              .set({ version: 2, updatedAt: new Date() })
              .where(eq(postgres.issues.id, fixture.issue));
            yield* addActivity(tx, actorOf(fixture), fixture.issue, "issue.changed", {
              previousStateId: fixture.home.stateId,
              stateId: fixture.other.stateId,
            });
          }),
        );
        yield* Deferred.succeed(written, void 0);
        expect(yield* Fiber.join(reader)).toEqual({ before: 1, after: 1 });
        const [fresh] = yield* db
          .select({ version: postgres.issues.version })
          .from(postgres.issues)
          .where(eq(postgres.issues.id, fixture.issue));
        expect(fresh?.version).toBe(2);
      }),
    );
  }, 20000);
});
