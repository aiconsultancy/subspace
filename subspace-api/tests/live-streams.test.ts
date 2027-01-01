import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { Deferred, Effect, Fiber, Queue, type Scope, Stream } from "effect";
import type { Done } from "effect/Cause";
import { Statement } from "effect/sql";
import { Database, databaseLayer } from "../src/db";
import { onBackend, SelectedDatabase, type SelectedDatabaseValue } from "../src/db/selected";
import * as sqlite from "../src/db/sqlite-schema";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import { CurrentMember, signedInAs } from "../src/identity";
import { createDecision } from "../src/decisions";
import { problem } from "../src/problems";
import { createComment } from "../src/issues";
import * as postgres from "../src/schema";
import { postgresRows, sqliteRows } from "../src/stores/fleet-reads/queries";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { Notifications } from "../src/stores/notifications/contract";
import { notificationsLayer } from "../src/stores/notifications/layer";
import {
  IssueChangeSource,
  subscribe,
  type Subscriber,
  type Notice,
  UpdateHub,
  updateHubLayer,
} from "../src/updates";
import { postgresChangeSourceLayer } from "../src/updates/postgres";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import {
  type Fixture,
  id,
  parseChange,
  type Project,
  seedPostgres,
  seedSqlite,
} from "./issue-activity-fixture";
import { withSqlite } from "./local-sqlite";

// Each case seeds its own organisation, so they can share one migrated PostgreSQL database.
let database: Awaited<ReturnType<typeof isolatedDatabase>>;

// The statement counts open 26 streams each. The limit in withLiveHub comes first.
setDefaultTimeout(30_000);

const liveReady = 'event: ready\ndata: {"badges":true}\n\n';

function openStream(member: (typeof CurrentMember)["Service"], project: Project) {
  return subscribe([project.key], true).pipe(
    Effect.provideService(CurrentMember, member),
    Effect.map(({ body }) => {
      if (body._tag !== "Stream") throw new Error("Expected an event stream.");
      return body.stream.pipe(Stream.decodeText);
    }),
  );
}

/** A stream's events, without their positions and the comment that keeps a quiet one open. */
const liveFrames = (...args: Parameters<typeof openStream>) =>
  Effect.map(openStream(...args), (stream) =>
    stream.pipe(
      Stream.filter((frame) => frame.startsWith("event:")),
      Stream.map((frame) => frame.replace(/^id: .*\n/mu, "")),
    ),
  );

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
  }).pipe(Effect.timeout("25 seconds"));
}

function withPostgresLive<A, E>(
  exercise: (
    fixture: Fixture,
    notices: Queue.Queue<string>,
  ) => Effect.Effect<A, E, Scope.Scope | SelectedDatabase>,
) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const fixture = yield* seedPostgres(yield* Database);
      const actual = yield* (yield* IssueChangeSource).open();
      const notices = yield* Queue.unbounded<string>();
      yield* Stream.runForEach(actual, (payload) => Queue.offer(notices, payload)).pipe(
        Effect.forkScoped,
      );
      return yield* exercise(fixture, notices);
    }).pipe(
      Effect.scoped,
      Effect.provide(postgresChangeSourceLayer()),
      Effect.provide(databaseLayer(database.url)),
    ),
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

/** Hears of the home project, so that a test can wait until the hub has handled a notice. */
const observeHome = (fixture: Fixture) =>
  Effect.gen(function* () {
    const hub = yield* UpdateHub;
    const queue = yield* Queue.dropping<Notice, Done>(8);
    const observer: Subscriber = {
      organisationId: fixture.org,
      memberId: "observer",
      projects: new Set([fixture.home.id]),
      accessRevision: 0,
      queue,
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => expect(hub.subscribe(observer)).toMatchObject({ resumed: false })),
      () => Effect.sync(() => hub.remove(observer)),
    );
    return queue;
  });

/** Opens a stream of the home project and holds it in its opening snapshot. Returns what lets it go on to two events. */
const holdAdmission = (member: LiveMember, fixture: Fixture) =>
  Effect.gen(function* () {
    const opening = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const admission = yield* liveFrames(member, fixture.home).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) =>
        // The stream has joined the hub and its opening snapshot has begun when its fleets are read.
        statement.compile()[0].includes("all_members_observer")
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
    return Deferred.succeed(resume, void 0).pipe(Effect.andThen(Fiber.join(admission)));
  });

const checkLiveAdmission = (
  fixture: Fixture,
  notices: Queue.Queue<string>,
  writer: SelectedDatabaseValue,
) =>
  withLiveHub((deliver) =>
    Effect.gen(function* () {
      const { author } = yield* liveMembers(fixture);
      const observed = yield* observeHome(fixture);
      const admit = yield* holdAdmission(author, fixture);
      yield* createComment(author, fixture.issue, { body: "A comment during admission" }).pipe(
        Effect.provideService(SelectedDatabase, writer),
      );
      const notice = yield* nextComment(notices, fixture);
      // More changes to another project than a stream's queue can hold.
      for (let count = 0; count < 200; count++)
        yield* deliver(
          JSON.stringify({ ...parseChange(notice), projectId: fixture.other.id, auditId: id() }),
        );
      yield* deliver(notice);
      // The hub handled every notice while the opening snapshot was paused.
      expect(yield* Queue.take(observed)).toMatchObject({
        update: { projectId: fixture.home.id },
      });
      const [ready, frame] = yield* admit;
      expect(ready).toBe(liveReady);
      expectComment(frame!, notice);
    }).pipe(Effect.scoped),
  );

const checkRevokedAdmission = (
  fixture: Fixture,
  notices: Queue.Queue<string>,
  writer: SelectedDatabaseValue,
) =>
  withLiveHub((deliver) =>
    Effect.gen(function* () {
      const { author, viewer } = yield* liveMembers(fixture);
      yield* seedFleetRequest(fixture, author, viewer);
      const observed = yield* observeHome(fixture);
      const admit = yield* holdAdmission(viewer, fixture);
      yield* createComment(author, fixture.issue, { body: "A comment during admission" }).pipe(
        Effect.provideService(SelectedDatabase, writer),
      );
      yield* deliver(yield* nextComment(notices, fixture));
      const write = writer.backend === "postgres" ? postgresRows(writer.db) : sqliteRows(writer.db);
      yield* write(sql`delete from initiative_memberships where user_id = ${viewer.id}`);
      yield* deliver(JSON.stringify({ organisationId: fixture.org, accessChanged: true }));
      // The hub handled both notices while the opening snapshot still had the old access.
      yield* Queue.take(observed);
      expect(yield* Queue.take(observed)).toMatchObject({ update: "accessChanged" });
      expect(yield* Effect.flip(admit)).toMatchObject({ status: 404 });
    }).pipe(Effect.scoped),
  );

test("a stream opening in a busy SQLite organisation keeps its own project's event", () =>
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

test("a stream whose member loses access on SQLite while it opens sends nothing", () =>
  withSqlite((db, path) =>
    Effect.gen(function* () {
      const fixture = yield* seedSqlite(db);
      const notices = yield* Queue.unbounded<string>();
      const writer = sqliteLiveDatabase(yield* openSqlite(path), notices);
      yield* checkRevokedAdmission(fixture, notices, writer).pipe(
        Effect.provideService(SelectedDatabase, sqliteLiveDatabase(db, notices)),
      );
    }),
  ));

test("a client that reads slowly still gets every change of a burst", () =>
  withSqlite((db) =>
    Effect.gen(function* () {
      const fixture = yield* seedSqlite(db);
      const notices = yield* Queue.unbounded<string>();
      yield* withLiveHub((deliver) =>
        Effect.gen(function* () {
          const { author } = yield* liveMembers(fixture);
          const stream = yield* liveFrames(author, fixture.home);
          const hub = yield* UpdateHub;
          const last = yield* Queue.unbounded<Notice, Done>();
          hub.subscribe({
            organisationId: fixture.org,
            memberId: "observer",
            projects: new Set([fixture.home.id]),
            accessRevision: 0,
            queue: last,
          });
          yield* createComment(author, fixture.issue, { body: "The first of a burst" });
          const change = parseChange(yield* nextComment(notices, fixture));
          const burst = Array.from({ length: 128 }, () =>
            JSON.stringify({ ...change, auditId: id() }),
          );
          for (const notice of burst) yield* deliver(notice);
          // The hub handled the whole burst before the client reads anything.
          yield* Queue.take(last).pipe(Effect.repeat({ times: burst.length - 1 }));
          const [ready, ...frames] = yield* stream.pipe(
            Stream.take(burst.length + 1),
            Stream.runCollect,
          );
          expect(ready).toBe(liveReady);
          expect(frames).toHaveLength(burst.length);
          frames.forEach((frame, index) => expectComment(frame, burst[index]!));
        }).pipe(Effect.scoped),
      ).pipe(Effect.provideService(SelectedDatabase, sqliteLiveDatabase(db, notices)));
    }),
  ));

test("a stream that fails on an event ends with a position that resumes nowhere and keeps the access", () =>
  withSqlite((db) =>
    Effect.gen(function* () {
      const fixture = yield* seedSqlite(db);
      const notices = yield* Queue.unbounded<string>();
      yield* withLiveHub((deliver) =>
        Effect.gen(function* () {
          const { viewer } = yield* liveMembers(fixture);
          const notifications = yield* Notifications;
          const stream = yield* openStream(viewer, fixture.home).pipe(
            Effect.provideService(Notifications, {
              ...notifications,
              scope: () => Effect.fail(problem(503, "An example failure.")),
            }),
          );
          yield* deliver(JSON.stringify({ organisationId: fixture.org, inboxUserId: viewer.id }));
          const [ready, last, ...more] = yield* Stream.runCollect(stream);
          const access = /^id: [0-9a-f]{12}\.0\.(\w+)$/mu.exec(ready!)![1];
          expect(last).toBe(`id: 000000000000.0.${access}\n\n`);
          expect(more).toEqual([]);
        }).pipe(Effect.scoped),
      ).pipe(Effect.provideService(SelectedDatabase, sqliteLiveDatabase(db, notices)));
    }),
  ));

/** Only an administrator sees the other projects now. The viewer is a member of the home project's. */
function limitViewer(db: (typeof Database)["Service"], fixture: Fixture) {
  return Effect.gen(function* () {
    const initiativeId = id();
    yield* db.insert(postgres.initiatives).values({
      id: initiativeId,
      organisationId: fixture.org,
      name: "Example initiative",
      ownerId: fixture.actor,
    });
    yield* db
      .update(postgres.organisations)
      .set({ initiativeAccessMode: "scoped" })
      .where(eq(postgres.organisations.id, fixture.org));
    yield* db
      .update(postgres.projects)
      .set({ initiativeId })
      .where(eq(postgres.projects.id, fixture.home.id));
    yield* db.insert(postgres.initiativeMemberships).values({
      organisationId: fixture.org,
      initiativeId,
      userId: fixture.assignee,
      role: "viewer",
    });
    return initiativeId;
  });
}

type LiveMember = (typeof CurrentMember)["Service"];

/** A contributor with scoped access operates the fleet, and one decision of its project waits for them. */
function seedFleetRequest(fixture: Fixture, author: LiveMember, contributor: LiveMember) {
  return Effect.gen(function* () {
    const selected = yield* SelectedDatabase;
    const read =
      selected.backend === "postgres" ? postgresRows(selected.db) : sqliteRows(selected.db);
    const fleetId = id();
    const initiativeId = id();
    yield* read(sql`insert into fleets (id, organisation_id, slug, name)
      values (${fleetId}, ${fixture.org}, 'example', 'Example fleet')`);
    yield* read(sql`insert into initiatives (id, organisation_id, name, owner_id, fleet_id)
      values (${initiativeId}, ${fixture.org}, 'Example initiative', ${author.id}, ${fleetId})`);
    yield* read(sql`update projects set initiative_id = ${initiativeId}
      where id = ${fixture.home.id}`);
    yield* read(sql`update organisations set initiative_access_mode = 'scoped'
      where id = ${fixture.org}`);
    yield* read(sql`insert into initiative_memberships (organisation_id, initiative_id, user_id, role)
      values (${fixture.org}, ${initiativeId}, ${contributor.id}, 'contributor')`);
    yield* read(sql`insert into fleet_access_grants (organisation_id, fleet_id, user_id, role)
      values (${fixture.org}, ${fleetId}, ${contributor.id}, 'admiral')`);
    yield* createDecision(author, {
      projectId: fixture.home.id,
      title: "Choose an example",
      decidedOn: "2026-01-02",
      decision: "Use the first example.",
      assigneeId: contributor.id,
    });
    return fleetId;
  });
}

const countLiveStatements = (fixture: Fixture, notices: Queue.Queue<string>) =>
  withLiveHub((deliver) =>
    Effect.gen(function* () {
      const { author, viewer } = yield* liveMembers(fixture);
      const fleetId = yield* seedFleetRequest(fixture, author, viewer);
      let unread = 0;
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
              yield* liveFrames(viewer, fixture.home).pipe(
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
            createComment(author, fixture.issue, {
              body: `@[Ada](member:${viewer.id}) ${body}`,
            }).pipe(
              Effect.tap(() => Effect.sync(() => unread++)),
              Effect.provideService(Statement.CurrentTransformer, count),
              Effect.andThen(nextComment(notices, fixture)),
            );
          statements = 0;
          const first = yield* comment("An example comment");
          yield* deliver(first);
          for (const frames of tabs) expectComment(yield* Queue.take(frames), first);
          const commentStatements = statements;

          statements = 0;
          yield* deliver(JSON.stringify({ organisationId: fixture.org, inboxUserId: viewer.id }));
          for (const frames of tabs) {
            const frame = yield* Queue.take(frames);
            expect(frame).toStartWith("event: notificationsChanged\n");
            expect(frame).toContain(`"total":${unread},`);
          }
          const inboxStatements = statements;

          statements = 0;
          yield* deliver(JSON.stringify({ organisationId: fixture.org, fleetId }));
          for (const frames of tabs)
            expect(yield* Queue.take(frames)).toBe(
              `event: channelStatusChanged\ndata: {"fleetId":"${fleetId}","count":1}\n\n`,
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

function expectSharedStatements(totals: number[][], commentReadsPerTab: number) {
  const [one, five, twenty] = totals;
  expect(five!.slice(1)).toEqual(one!.slice(1));
  expect(twenty!.slice(1)).toEqual(one!.slice(1));
  const comment = one![0]!;
  expect(five![0]).toBe(comment + 4 * commentReadsPerTab);
  expect(twenty![0]).toBe(comment + 19 * commentReadsPerTab);
}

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
  // Each tab checks the version of its access and whether it may see the issue.
  expectSharedStatements(totals, 2);
});

describe.skipIf(!testDatabase)("live streams on PostgreSQL", () => {
  beforeAll(async () => {
    database = await isolatedDatabase("live_streams");
  });
  afterAll(() => database.drop());

  test("a stream opening in a busy PostgreSQL organisation keeps its own project's event", () =>
    withPostgresLive((fixture, notices) =>
      Effect.flatMap(SelectedDatabase, (writer) => checkLiveAdmission(fixture, notices, writer)),
    ));

  test("a stream whose member loses access on PostgreSQL while it opens sends nothing", () =>
    withPostgresLive((fixture, notices) =>
      Effect.flatMap(SelectedDatabase, (writer) => checkRevokedAdmission(fixture, notices, writer)),
    ));

  test("streams of one member signed in with different grants do not share an event", () =>
    withPostgresLive((fixture, notices) =>
      withLiveHub((deliver) =>
        Effect.gen(function* () {
          const db = yield* SelectedDatabase;
          if (db.backend !== "postgres") return yield* Effect.die("Expected PostgreSQL.");
          yield* limitViewer(db.db, fixture);
          yield* db.db
            .update(postgres.users)
            .set({ role: "admin", tokenRole: "admin" })
            .where(eq(postgres.users.id, fixture.assignee));
          const { author, viewer } = yield* liveMembers(fixture);
          const open = (grant: "admin" | "member") =>
            openStream({ ...viewer, ...signedInAs(viewer, "token", grant) }, fixture.home);
          const [limited, administrator] = yield* Effect.all([open("member"), open("admin")]);
          yield* createComment(author, fixture.issue, { body: "An example comment" });
          const comment = yield* nextComment(notices, fixture);
          yield* deliver(
            JSON.stringify({
              organisationId: fixture.org,
              projectId: fixture.home.id,
              trackerProjectId: fixture.other.id,
              evidenceProjectKey: fixture.home.key,
            }),
          );
          yield* deliver(comment);
          const [limitedFrames, administratorFrames] = yield* Effect.all(
            [
              limited.pipe(Stream.take(3), Stream.runCollect),
              administrator.pipe(Stream.take(3), Stream.runCollect),
            ],
            { concurrency: "unbounded" },
          );
          // What the limited stream may not see only moves its position.
          expect(limitedFrames[1]).toMatch(/^id: [0-9a-f]+\.1\.\w+\n\n$/u);
          expectComment(limitedFrames[2]!, comment);
          expect(administratorFrames[1]).toStartWith("event: projectEvidenceChanged\n");
          expectComment(administratorFrames[2]!, comment);
        }).pipe(Effect.scoped),
      ),
    ));

  test("a slow stream rechecks access after another tab delivers the same event", () =>
    withPostgresLive((fixture, notices) =>
      withLiveHub((deliver) =>
        Effect.gen(function* () {
          const db = yield* SelectedDatabase;
          if (db.backend !== "postgres") return yield* Effect.die("Expected PostgreSQL.");
          const { author, viewer } = yield* liveMembers(fixture);
          const initiativeId = yield* limitViewer(db.db, fixture);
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
    ));

  test("each tab keeps to its own project after access changes", () =>
    withPostgresLive((fixture, notices) =>
      withLiveHub((deliver) =>
        Effect.gen(function* () {
          const db = yield* SelectedDatabase;
          if (db.backend !== "postgres") return yield* Effect.die("Expected PostgreSQL.");
          const { author, viewer } = yield* liveMembers(fixture);
          const initiativeId = yield* limitViewer(db.db, fixture);
          yield* db.db
            .update(postgres.projects)
            .set({ initiativeId })
            .where(eq(postgres.projects.id, fixture.other.id));
          const open = (project: Project) =>
            Effect.gen(function* () {
              const frames = yield* Queue.unbounded<string>();
              const stream = yield* liveFrames(viewer, project);
              yield* Stream.runForEach(stream, (frame) => Queue.offer(frames, frame)).pipe(
                Effect.forkScoped,
              );
              expect(yield* Queue.take(frames)).toBe(liveReady);
              return frames;
            });
          const [home, other] = yield* Effect.all([open(fixture.home), open(fixture.other)]);
          yield* db.db
            .update(postgres.initiativeMemberships)
            .set({ role: "contributor" })
            .where(eq(postgres.initiativeMemberships.initiativeId, initiativeId));
          // One event for both tabs, so that they share the read of the new access.
          yield* deliver(JSON.stringify({ organisationId: fixture.org, inboxUserId: viewer.id }));
          for (const frames of [home, other])
            expect(yield* Queue.take(frames)).toBe("event: accessChanged\ndata: null\n\n");

          yield* createComment(author, fixture.issue, { body: "An example comment" });
          const comment = yield* nextComment(notices, fixture);
          yield* deliver(comment);
          yield* deliver(
            JSON.stringify({
              organisationId: fixture.org,
              projectId: fixture.other.id,
              trackerProjectId: fixture.other.id,
              evidenceProjectKey: fixture.other.key,
            }),
          );
          expectComment(yield* Queue.take(home), comment);
          expect(yield* Queue.take(other)).toStartWith("event: projectEvidenceChanged\n");
        }).pipe(Effect.scoped),
      ),
    ));

  test("a slow inbox count does not hold back a revocation", () =>
    withPostgresLive((fixture) =>
      withLiveHub((deliver) =>
        Effect.gen(function* () {
          const db = yield* SelectedDatabase;
          if (db.backend !== "postgres") return yield* Effect.die("Expected PostgreSQL.");
          const { viewer } = yield* liveMembers(fixture);
          const initiativeId = yield* limitViewer(db.db, fixture);
          const notifications = yield* Notifications;
          const stream = yield* liveFrames(viewer, fixture.home).pipe(
            Effect.provideService(Notifications, {
              ...notifications,
              scope: () => Effect.never,
            }),
          );
          yield* db.db
            .delete(postgres.initiativeMemberships)
            .where(eq(postgres.initiativeMemberships.initiativeId, initiativeId));
          yield* deliver(JSON.stringify({ organisationId: fixture.org, inboxUserId: viewer.id }));
          const [, frame] = yield* stream.pipe(Stream.take(2), Stream.runCollect);
          expect(frame).toBe("event: accessChanged\ndata: null\n\n");
        }).pipe(Effect.scoped),
      ),
    ));

  test("shares PostgreSQL comment and badge reads across a member's streams", async () =>
    expectSharedStatements(await withPostgresLive(countLiveStatements), 0));
});
