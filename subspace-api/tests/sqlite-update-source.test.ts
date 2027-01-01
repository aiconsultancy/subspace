import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { Deferred, Effect, Exit, Fiber, Option, Queue, Stream } from "effect";
import type { Done } from "effect/Cause";
import type { SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { issueActivityInput } from "../src/stores/issue-activity/activity";
import { type SqliteIssueActivity, sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import {
  IssueChangeSource,
  UpdateHub,
  updateHubLayer,
  type Subscriber,
  type Notice,
} from "../src/updates";
import { sqliteIssueChanges } from "../src/updates/sqlite";
import { withSqlite } from "./local-sqlite";

type Hub = (typeof UpdateHub)["Service"];
type Source = (typeof IssueChangeSource)["Service"];
type Project = { readonly id: string; readonly key: string; readonly stateId: string };
type Fixture = {
  readonly org: string;
  readonly otherOrg: string;
  readonly actor: string;
  readonly home: Project;
  readonly other: Project;
  readonly issue: string;
};

const id = () => crypto.randomUUID();

function seedProject(db: SqliteDatabase, organisationId: string, leadId: string, key: string) {
  return Effect.gen(function* () {
    const projectId = id();
    const stateId = id();
    yield* db.insert(sqlite.projects).values({
      id: projectId,
      organisationId,
      key,
      name: `${key} project`,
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
    return { id: projectId, key, stateId } satisfies Project;
  });
}

function seed(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const org = id();
    const otherOrg = id();
    const actor = id();
    yield* db.insert(sqlite.organisations).values([
      { id: org, provider: "dev", externalId: `changes-${org}` },
      { id: otherOrg, provider: "dev", externalId: `changes-${otherOrg}` },
    ]);
    yield* db.insert(sqlite.users).values({
      id: actor,
      organisationId: org,
      subject: `${actor}@example.com`,
      displayName: "Ada Actor",
      role: "admin",
    });
    const home = yield* seedProject(db, org, actor, "HOM");
    const other = yield* seedProject(db, org, actor, "OTH");
    const issue = id();
    yield* db.insert(sqlite.issues).values({
      id: issue,
      organisationId: org,
      projectId: home.id,
      number: 1,
      identifier: "HOM-1",
      ...issueTextValues({ title: "Original title", summary: "Example summary" }),
      stateId: home.stateId,
      createdById: actor,
    });
    return { org, otherOrg, actor, home, other, issue } satisfies Fixture;
  });
}

const actorActivity = (fixture: Fixture) =>
  issueActivityInput(
    { organisationId: fixture.org, id: fixture.actor, source: "rest", relayedCrew: null },
    fixture.issue,
    "issue.changed",
  );

function reviseIssue(activity: SqliteIssueActivity, fixture: Fixture, version: number) {
  return activity.withIssueActivity((tx, append) =>
    Effect.gen(function* () {
      yield* tx
        .update(sqlite.issues)
        .set({ version })
        .where(
          and(eq(sqlite.issues.organisationId, fixture.org), eq(sqlite.issues.id, fixture.issue)),
        );
      return yield* append(actorActivity(fixture));
    }),
  );
}

const subscriber = (memberId: string, organisationId: string, projects: readonly string[]) =>
  Effect.map(Queue.dropping<Notice, Done>(8), (queue): Subscriber => ({
    organisationId,
    memberId,
    projects: new Set(projects),
    accessRevision: 0,
    queue,
  }));

const admit = (hub: Hub, subject: Subscriber) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 1000; attempt++) {
      const admission = hub.subscribe(subject);
      if (admission !== "offline") return admission;
      yield* Effect.yieldNow;
    }
    return "offline" as const;
  });

const changeOf = ({ update }: Notice) => (update === "accessChanged" ? update : update.data);

const next = (queue: Queue.Queue<Notice, Done>) =>
  Queue.take(queue).pipe(
    Effect.timeoutOption("2 seconds"),
    Effect.map((received) => Option.getOrNull(Option.map(received, changeOf))),
  );

const withHub = <A, E>(source: Source, body: (hub: Hub) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const hub = yield* UpdateHub;
    return yield* body(hub);
  }).pipe(
    Effect.provide(updateHubLayer({ perUser: 4, total: 8 })),
    Effect.provideService(IssueChangeSource, source),
  );

// The returned fiber runs the read. `opened` completes once open() has subscribed, so any later publish reaches it.
const reading = (source: Source, sink: Queue.Queue<string, Done>) =>
  Effect.gen(function* () {
    const opened = yield* Deferred.make<void>();
    const fiber = yield* Effect.scoped(
      Effect.gen(function* () {
        const changes = yield* source.open();
        yield* Deferred.succeed(opened, void 0);
        return yield* Stream.runForEach(changes, (payload) =>
          Queue.offer(sink, payload).pipe(Effect.asVoid),
        );
      }),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(opened);
    return fiber;
  });

describe("the SQLite issue update source", () => {
  test("delivers a committed SQLite write only to its organisation and project", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const fixture = yield* seed(db);
        const { source, publish } = yield* sqliteIssueChanges();
        const activity = sqliteIssueActivity(db, publish);
        const home = yield* subscriber("home", fixture.org, [fixture.home.id]);
        const other = yield* subscriber("other", fixture.org, [fixture.other.id]);
        const foreign = yield* subscriber("foreign", fixture.otherOrg, [fixture.home.id]);
        yield* withHub(source, (hub) =>
          Effect.gen(function* () {
            expect(yield* admit(hub, home)).toMatchObject({ resumed: false });
            expect(yield* admit(hub, other)).toMatchObject({ resumed: false });
            expect(yield* admit(hub, foreign)).toMatchObject({ resumed: false });

            yield* reviseIssue(activity, fixture, 2);
            expect(yield* next(home.queue)).toMatchObject({
              identifier: "HOM-1",
              projectKey: "HOM",
              version: 2,
              action: "issueUpdated",
            });

            // Changes are delivered in order, so the second one reaching home means the first has finished at every other queue.
            yield* reviseIssue(activity, fixture, 3);
            expect(yield* next(home.queue)).toMatchObject({ version: 3 });
            expect(yield* Queue.size(other.queue)).toBe(0);
            expect(yield* Queue.size(foreign.queue)).toBe(0);
          }),
        );
      }),
    );
  });

  test("a rolled back SQLite write publishes nothing and leaves no activity", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const fixture = yield* seed(db);
        const { source, publish } = yield* sqliteIssueChanges();
        const activity = sqliteIssueActivity(db, publish);
        const home = yield* subscriber("home", fixture.org, [fixture.home.id]);
        yield* withHub(source, (hub) =>
          Effect.gen(function* () {
            expect(yield* admit(hub, home)).toMatchObject({ resumed: false });

            const rolledBack = yield* Effect.exit(
              activity.withIssueActivity((tx, append) =>
                Effect.gen(function* () {
                  yield* tx
                    .update(sqlite.issues)
                    .set({ version: 2 })
                    .where(eq(sqlite.issues.id, fixture.issue));
                  yield* append(actorActivity(fixture));
                  return yield* Effect.fail("roll back");
                }),
              ),
            );
            expect(Exit.isFailure(rolledBack)).toBe(true);
            expect(
              yield* db
                .select({ version: sqlite.issues.version })
                .from(sqlite.issues)
                .where(eq(sqlite.issues.id, fixture.issue)),
            ).toEqual([{ version: 1 }]);
            expect(
              yield* db.select({ id: sqlite.issueActivity.id }).from(sqlite.issueActivity),
            ).toEqual([]);

            // The rolled back change would have been delivered first, so this sentinel proves it never was.
            yield* reviseIssue(activity, fixture, 3);
            expect(yield* next(home.queue)).toMatchObject({ version: 3 });
          }),
        );
      }),
    );
  });

  test("a commit with no subscriber does not wait and replays nothing later", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const fixture = yield* seed(db);
        const { source, publish } = yield* sqliteIssueChanges();
        const activity = sqliteIssueActivity(db, publish);
        const committed = yield* reviseIssue(activity, fixture, 2).pipe(
          Effect.timeoutOption("2 seconds"),
        );
        expect(Option.isSome(committed)).toBe(true);

        const home = yield* subscriber("home", fixture.org, [fixture.home.id]);
        yield* withHub(source, (hub) =>
          Effect.gen(function* () {
            expect(yield* admit(hub, home)).toMatchObject({ resumed: false });
            yield* reviseIssue(activity, fixture, 3);
            expect(yield* next(home.queue)).toMatchObject({ version: 3 });
          }),
        );
      }),
    );
  });

  test("a cancelled read stops receiving and a later read starts without replay", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { source, publish } = yield* sqliteIssueChanges();
          const first = yield* Queue.unbounded<string, Done>();
          const firstReader = yield* reading(source, first);
          yield* publish("one");
          expect(yield* Queue.take(first)).toBe("one");

          yield* Fiber.interrupt(firstReader);
          yield* publish("after cancel");

          const second = yield* Queue.unbounded<string, Done>();
          const secondReader = yield* reading(source, second);
          yield* publish("after reopen");
          expect(yield* Queue.take(second)).toBe("after reopen");
          yield* Fiber.interrupt(secondReader);
        }),
      ),
    );
  });

  test("a committed access change reaches its organisation's subscribers after the commit", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const fixture = yield* seed(db);
        const { source, publish } = yield* sqliteIssueChanges();
        const activity = sqliteIssueActivity(db, publish);
        const home = yield* subscriber("home", fixture.org, [fixture.home.id]);
        const foreign = yield* subscriber("foreign", fixture.otherOrg, [fixture.home.id]);
        yield* withHub(source, (hub) =>
          Effect.gen(function* () {
            expect(yield* admit(hub, home)).toMatchObject({ resumed: false });
            expect(yield* admit(hub, foreign)).toMatchObject({ resumed: false });

            yield* db.transaction((tx) =>
              Effect.gen(function* () {
                yield* tx
                  .update(sqlite.projects)
                  .set({ name: "Renamed" })
                  .where(eq(sqlite.projects.id, fixture.home.id));
                yield* activity.publishAccessChanged(fixture.org);
              }),
            );
            expect(yield* next(home.queue)).toBe("accessChanged");
            expect(home.accessRevision).toBe(1);
            expect(yield* Queue.size(foreign.queue)).toBe(0);
            expect(foreign.accessRevision).toBe(0);
          }),
        );
      }),
    );
  });

  test("a rolled back access change publishes nothing", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const fixture = yield* seed(db);
        const { source, publish } = yield* sqliteIssueChanges();
        const activity = sqliteIssueActivity(db, publish);
        const home = yield* subscriber("home", fixture.org, [fixture.home.id]);
        yield* withHub(source, (hub) =>
          Effect.gen(function* () {
            expect(yield* admit(hub, home)).toMatchObject({ resumed: false });

            const rolledBack = yield* Effect.exit(
              db.transaction((tx) =>
                Effect.gen(function* () {
                  yield* tx
                    .update(sqlite.projects)
                    .set({ name: "Renamed" })
                    .where(eq(sqlite.projects.id, fixture.home.id));
                  yield* activity.publishAccessChanged(fixture.org);
                  return yield* Effect.fail("roll back");
                }),
              ),
            );
            expect(Exit.isFailure(rolledBack)).toBe(true);

            // The rolled back change would have arrived first, so this sentinel proves it never was.
            yield* reviseIssue(activity, fixture, 2);
            expect(yield* next(home.queue)).toMatchObject({ version: 2 });
            expect(home.accessRevision).toBe(0);
          }),
        );
      }),
    );
  });
});
