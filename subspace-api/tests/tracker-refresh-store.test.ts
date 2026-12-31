import { describe, expect, test } from "bun:test";
import { and, asc, eq } from "drizzle-orm";
import { Effect, Exit } from "effect";
import { Client } from "pg";
import { Database, databaseLayer } from "../src/db";
import type { SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { refreshTrackers } from "../src/issues";
import * as postgres from "../src/schema";
import {
  type IssueActivityPublisher,
  sqliteIssueActivity,
} from "../src/stores/issue-activity/sqlite";
import { refreshTrackerStates } from "../src/stores/tracker-refresh/policy";
import { sqliteTrackerRefreshStore } from "../src/stores/tracker-refresh/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isIssueChange } from "./issue-channel";
import { withSqlite } from "./local-sqlite";

type StateType = (typeof postgres.stateTypes)[number];
type Fixture = {
  readonly org: string;
  readonly actor: string;
  readonly projectId: string;
  readonly key: string;
  readonly states: Record<StateType, string>;
};
type TestMember = { organisationId: string; id: string | null; source: "rest"; relayedCrew: null };
type Seed = {
  readonly state: StateType;
  readonly type?: "issue" | "tracker";
  readonly parentId?: string;
  readonly archived?: boolean;
};
type Issue = { readonly id: string; readonly identifier: string };
type IssueState = {
  readonly stateId: string;
  readonly version: number;
  readonly startedAt: Date | null;
  readonly completedAt: Date | null;
  readonly canceledAt: Date | null;
};
type Activity = {
  readonly issueId: string;
  readonly kind: string;
  readonly data: unknown;
  readonly actorId: string | null;
  readonly source: string;
};
type Audit = {
  readonly id: string;
  readonly entityType: string;
  readonly entityId: string | null;
  readonly projectId: string | null;
  readonly action: string;
  readonly summary: string;
  readonly changes: unknown;
  readonly actorType: string;
  readonly actorId: string | null;
  readonly actorDisplayName: string | null;
  readonly source: string;
};
type Harness = {
  readonly fixture: Fixture;
  readonly insert: (seed: Seed) => Effect.Effect<Issue, unknown>;
  readonly refresh: (
    member: TestMember,
    candidates: readonly (string | null)[],
    after?: Effect.Effect<void, unknown>,
  ) => Effect.Effect<void, unknown>;
  readonly issue: (issueId: string) => Effect.Effect<IssueState | undefined, unknown>;
  readonly activity: (issueId: string) => Effect.Effect<Activity[], unknown>;
  readonly audits: () => Effect.Effect<Audit[], unknown>;
  readonly events: () => Effect.Effect<Record<string, unknown>[], unknown>;
};
type Engine = {
  readonly name: string;
  readonly skip: boolean;
  readonly run: <A>(use: (harness: Harness) => Effect.Effect<A, unknown>) => Promise<A>;
};

const id = () => crypto.randomUUID();
const stateTypes = postgres.stateTypes;

const memberOf = (fixture: Fixture, actor: string | null = fixture.actor): TestMember => ({
  organisationId: fixture.org,
  id: actor,
  source: "rest",
  relayedCrew: null,
});

async function listenPostgres(url: string) {
  const client = new Client({ connectionString: url });
  await client.connect();
  await client.query("LISTEN subspace_issues");
  const payloads: string[] = [];
  client.on("notification", (message) => {
    if (message.channel === "subspace_issues" && message.payload && isIssueChange(message.payload))
      payloads.push(message.payload);
  });
  return {
    async drain(within = 500) {
      const found: Record<string, unknown>[] = [];
      for (;;) {
        const deadline = Date.now() + within;
        let payload = payloads.shift();
        while (payload === undefined && Date.now() < deadline) {
          await Bun.sleep(10);
          payload = payloads.shift();
        }
        if (payload === undefined) return found;
        found.push(JSON.parse(payload));
      }
    },
    close: () => client.end(),
  };
}

function seedSqlite(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const org = id();
    const actor = id();
    const projectId = id();
    const stateIds = Object.fromEntries(stateTypes.map((type) => [type, id()])) as Record<
      StateType,
      string
    >;
    yield* db
      .insert(sqlite.organisations)
      .values({ id: org, provider: "dev", externalId: `tracker-${org}` });
    yield* db.insert(sqlite.users).values({
      id: actor,
      organisationId: org,
      subject: `${actor}@example.com`,
      displayName: "Ada Actor",
    });
    yield* db.insert(sqlite.projects).values({
      id: projectId,
      organisationId: org,
      key: "TRK",
      name: "Tracker project",
      leadId: actor,
      createdByUserId: actor,
      defaultStateId: stateIds.backlog,
    });
    yield* db.insert(sqlite.states).values(
      stateTypes.map((type) => ({
        id: stateIds[type],
        organisationId: org,
        projectId,
        ...workflowStateNameValues({ name: type }),
        type,
        position: 1,
        isDefault: type === "backlog",
      })),
    );
    return { org, actor, projectId, key: "TRK", states: stateIds } satisfies Fixture;
  });
}

function seedPostgres(db: (typeof Database)["Service"]) {
  return Effect.gen(function* () {
    const org = id();
    const actor = id();
    const projectId = id();
    const stateIds = Object.fromEntries(stateTypes.map((type) => [type, id()])) as Record<
      StateType,
      string
    >;
    yield* db
      .insert(postgres.organisations)
      .values({ id: org, provider: "dev", externalId: `tracker-${org}` });
    yield* db.insert(postgres.users).values({
      id: actor,
      organisationId: org,
      subject: `${actor}@example.com`,
      displayName: "Ada Actor",
    });
    yield* db.insert(postgres.projects).values({
      id: projectId,
      organisationId: org,
      key: "TRK",
      name: "Tracker project",
      leadId: actor,
      createdByUserId: actor,
      defaultStateId: stateIds.backlog,
    });
    yield* db.insert(postgres.states).values(
      stateTypes.map((type) => ({
        id: stateIds[type],
        organisationId: org,
        projectId,
        name: type,
        type,
        position: 1,
        isDefault: type === "backlog",
      })),
    );
    return { org, actor, projectId, key: "TRK", states: stateIds } satisfies Fixture;
  });
}

function sqliteHarness(
  db: SqliteDatabase,
  fixture: Fixture,
  events: Record<string, unknown>[],
): Harness {
  const publish: IssueActivityPublisher = (payload) =>
    Effect.sync(() => {
      if (isIssueChange(payload)) events.push(JSON.parse(payload));
    });
  const activity = sqliteIssueActivity(db, publish);
  let sequence = 0;
  return {
    fixture,
    insert: (seed) =>
      Effect.gen(function* () {
        sequence += 1;
        const issue = { id: id(), identifier: `${fixture.key}-${sequence}` };
        yield* db.insert(sqlite.issues).values({
          id: issue.id,
          organisationId: fixture.org,
          projectId: fixture.projectId,
          number: sequence,
          identifier: issue.identifier,
          type: seed.type ?? "issue",
          ...issueTextValues({ title: "Tracked work", summary: "Example summary" }),
          stateId: fixture.states[seed.state],
          parentId: seed.parentId ?? null,
          createdById: fixture.actor,
          archivedAt: seed.archived ? new Date() : null,
        });
        return issue;
      }),
    refresh: (member, candidates, after = Effect.void) =>
      activity.withIssueActivity((tx, append) =>
        refreshTrackerStates(sqliteTrackerRefreshStore(tx, member, append), candidates).pipe(
          Effect.andThen(after),
        ),
      ),
    issue: (issueId) =>
      db
        .select({
          stateId: sqlite.issues.stateId,
          version: sqlite.issues.version,
          startedAt: sqlite.issues.startedAt,
          completedAt: sqlite.issues.completedAt,
          canceledAt: sqlite.issues.canceledAt,
        })
        .from(sqlite.issues)
        .where(and(eq(sqlite.issues.organisationId, fixture.org), eq(sqlite.issues.id, issueId)))
        .pipe(Effect.map(([row]) => row)),
    activity: (issueId) =>
      db
        .select({
          issueId: sqlite.issueActivity.issueId,
          kind: sqlite.issueActivity.kind,
          data: sqlite.issueActivity.data,
          actorId: sqlite.issueActivity.actorId,
          source: sqlite.issueActivity.source,
        })
        .from(sqlite.issueActivity)
        .where(eq(sqlite.issueActivity.issueId, issueId))
        .orderBy(asc(sqlite.issueActivity.createdAt)),
    audits: () =>
      db
        .select({
          id: sqlite.auditLogs.id,
          entityType: sqlite.auditLogs.entityType,
          entityId: sqlite.auditLogs.entityId,
          projectId: sqlite.auditLogs.projectId,
          action: sqlite.auditLogs.action,
          summary: sqlite.auditLogs.summary,
          changes: sqlite.auditLogs.changes,
          actorType: sqlite.auditLogs.actorType,
          actorId: sqlite.auditLogs.actorId,
          actorDisplayName: sqlite.auditLogs.actorDisplayName,
          source: sqlite.auditLogs.source,
        })
        .from(sqlite.auditLogs)
        .where(eq(sqlite.auditLogs.organisationId, fixture.org)),
    events: () => Effect.sync(() => events.splice(0)),
  };
}

function postgresHarness(
  db: (typeof Database)["Service"],
  fixture: Fixture,
  listener: Awaited<ReturnType<typeof listenPostgres>>,
): Harness {
  let sequence = 0;
  return {
    fixture,
    insert: (seed) =>
      Effect.gen(function* () {
        sequence += 1;
        const issue = { id: id(), identifier: `${fixture.key}-${sequence}` };
        yield* db.insert(postgres.issues).values({
          id: issue.id,
          organisationId: fixture.org,
          projectId: fixture.projectId,
          number: sequence,
          identifier: issue.identifier,
          type: seed.type ?? "issue",
          title: "Tracked work",
          summary: "Example summary",
          stateId: fixture.states[seed.state],
          parentId: seed.parentId ?? null,
          createdById: fixture.actor,
          archivedAt: seed.archived ? new Date() : null,
        });
        return issue;
      }),
    refresh: (member, candidates, after = Effect.void) =>
      db.transaction((tx) => refreshTrackers(tx, member, candidates).pipe(Effect.andThen(after))),
    issue: (issueId) =>
      db
        .select({
          stateId: postgres.issues.stateId,
          version: postgres.issues.version,
          startedAt: postgres.issues.startedAt,
          completedAt: postgres.issues.completedAt,
          canceledAt: postgres.issues.canceledAt,
        })
        .from(postgres.issues)
        .where(
          and(eq(postgres.issues.organisationId, fixture.org), eq(postgres.issues.id, issueId)),
        )
        .pipe(Effect.map(([row]) => row)),
    activity: (issueId) =>
      db
        .select({
          issueId: postgres.issueActivity.issueId,
          kind: postgres.issueActivity.kind,
          data: postgres.issueActivity.data,
          actorId: postgres.issueActivity.actorId,
          source: postgres.issueActivity.source,
        })
        .from(postgres.issueActivity)
        .where(eq(postgres.issueActivity.issueId, issueId))
        .orderBy(asc(postgres.issueActivity.createdAt)),
    audits: () =>
      db
        .select({
          id: postgres.auditLogs.id,
          entityType: postgres.auditLogs.entityType,
          entityId: postgres.auditLogs.entityId,
          projectId: postgres.auditLogs.projectId,
          action: postgres.auditLogs.action,
          summary: postgres.auditLogs.summary,
          changes: postgres.auditLogs.changes,
          actorType: postgres.auditLogs.actorType,
          actorId: postgres.auditLogs.actorId,
          actorDisplayName: postgres.auditLogs.actorDisplayName,
          source: postgres.auditLogs.source,
        })
        .from(postgres.auditLogs)
        .where(eq(postgres.auditLogs.organisationId, fixture.org)),
    events: () => Effect.promise(() => listener.drain()),
  };
}

async function withSqliteHarness<A>(use: (harness: Harness) => Effect.Effect<A, unknown>) {
  return withSqlite((db) =>
    Effect.gen(function* () {
      const events: Record<string, unknown>[] = [];
      const fixture = yield* seedSqlite(db);
      return yield* use(sqliteHarness(db, fixture, events));
    }),
  );
}

async function withPostgresHarness<A>(use: (harness: Harness) => Effect.Effect<A, unknown>) {
  const fixture = await isolatedDatabase("tracker_refresh");
  try {
    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* Database;
          const listener = yield* Effect.acquireRelease(
            Effect.promise(() => listenPostgres(fixture.url)),
            (resource) => Effect.promise(() => resource.close()),
          );
          const seeded = yield* seedPostgres(db);
          return yield* use(postgresHarness(db, seeded, listener));
        }).pipe(Effect.provide(databaseLayer(fixture.url))),
      ),
    );
  } finally {
    await fixture.drop();
  }
}

const engines: Engine[] = [
  { name: "SQLite", skip: false, run: withSqliteHarness },
  { name: "PostgreSQL", skip: !testDatabase, run: withPostgresHarness },
];

for (const engine of engines) {
  const suite = engine.skip ? describe.skip : describe;
  suite(`tracker state refresh on ${engine.name}`, () => {
    test(
      "derives a tracker from its active children and records one change",
      () =>
        engine.run((h) =>
          Effect.gen(function* () {
            const member = memberOf(h.fixture);
            const tracker = yield* h.insert({ type: "tracker", state: "backlog" });
            const done = yield* h.insert({ state: "completed", parentId: tracker.id });
            const archived = yield* h.insert({
              state: "started",
              parentId: tracker.id,
              archived: true,
            });

            yield* h.refresh(member, [done.id]);

            expect(yield* h.issue(tracker.id)).toEqual({
              stateId: h.fixture.states.completed,
              version: 2,
              startedAt: expect.any(Date),
              completedAt: expect.any(Date),
              canceledAt: null,
            });
            expect(yield* h.issue(done.id)).toMatchObject({
              stateId: h.fixture.states.completed,
              version: 1,
            });
            expect(yield* h.issue(archived.id)).toMatchObject({
              stateId: h.fixture.states.started,
              version: 1,
            });

            expect(yield* h.activity(tracker.id)).toEqual([
              {
                issueId: tracker.id,
                kind: "issue.state-derived",
                data: { stateId: h.fixture.states.completed },
                actorId: h.fixture.actor,
                source: "rest",
              },
            ]);

            const audits = yield* h.audits();
            expect(audits).toEqual([
              {
                id: expect.any(String),
                entityType: "Issue",
                entityId: tracker.id,
                projectId: h.fixture.projectId,
                action: "issueStatusChanged",
                summary: "issue.state-derived",
                changes: { stateId: h.fixture.states.completed },
                actorType: "human",
                actorId: h.fixture.actor,
                actorDisplayName: "Ada Actor",
                source: "rest",
              },
            ]);
            expect(yield* h.events()).toEqual([
              expect.objectContaining({
                organisationId: h.fixture.org,
                projectId: h.fixture.projectId,
                projectKey: "TRK",
                issueId: tracker.id,
                identifier: tracker.identifier,
                parentIdentifier: null,
                version: 2,
                auditId: audits[0]?.id,
                action: "issueUpdated",
                actorType: "human",
              }),
            ]);
          }),
        ),
      20000,
    );

    test(
      "walks through a normal issue to a tracker above and derives nested trackers",
      () =>
        engine.run((h) =>
          Effect.gen(function* () {
            const member = memberOf(h.fixture);
            const outer = yield* h.insert({ type: "tracker", state: "backlog" });
            const middle = yield* h.insert({ state: "started", parentId: outer.id });
            const inner = yield* h.insert({
              type: "tracker",
              state: "backlog",
              parentId: middle.id,
            });
            const leaf = yield* h.insert({ state: "started", parentId: inner.id });

            yield* h.refresh(member, [leaf.id]);

            expect(yield* h.issue(inner.id)).toMatchObject({
              stateId: h.fixture.states.started,
              version: 2,
            });
            expect(yield* h.issue(outer.id)).toMatchObject({
              stateId: h.fixture.states.started,
              version: 2,
            });
            expect(yield* h.issue(middle.id)).toMatchObject({
              stateId: h.fixture.states.started,
              version: 1,
            });
            expect(yield* h.activity(middle.id)).toEqual([]);
            expect(yield* h.activity(leaf.id)).toEqual([]);
            expect(yield* h.activity(inner.id)).toHaveLength(1);
            expect(yield* h.activity(outer.id)).toHaveLength(1);
            expect(yield* h.audits()).toHaveLength(2);
            expect((yield* h.events()).map((event) => [event.issueId, event.version])).toEqual([
              [inner.id, 2],
              [outer.id, 2],
            ]);
          }),
        ),
      20000,
    );

    test(
      "uses a normal direct child's state rather than its descendant's state",
      () =>
        engine.run((h) =>
          Effect.gen(function* () {
            const tracker = yield* h.insert({ type: "tracker", state: "backlog" });
            const direct = yield* h.insert({ state: "completed", parentId: tracker.id });
            const descendant = yield* h.insert({ state: "started", parentId: direct.id });

            yield* h.refresh(memberOf(h.fixture), [descendant.id]);

            expect(yield* h.issue(tracker.id)).toMatchObject({
              stateId: h.fixture.states.completed,
              version: 2,
            });
            expect(yield* h.issue(direct.id)).toMatchObject({
              stateId: h.fixture.states.completed,
              version: 1,
            });
            expect(yield* h.activity(direct.id)).toEqual([]);
          }),
        ),
      20000,
    );

    test(
      "ignores archived trackers and archived children without changing them",
      () =>
        engine.run((h) =>
          Effect.gen(function* () {
            const member = memberOf(h.fixture);
            const top = yield* h.insert({ type: "tracker", state: "started" });
            const archivedTracker = yield* h.insert({
              type: "tracker",
              state: "started",
              parentId: top.id,
              archived: true,
            });
            const leaf = yield* h.insert({ state: "backlog", parentId: archivedTracker.id });

            yield* h.refresh(member, [leaf.id]);

            expect(yield* h.issue(archivedTracker.id)).toMatchObject({
              stateId: h.fixture.states.started,
              version: 1,
            });
            expect(yield* h.activity(archivedTracker.id)).toEqual([]);
            expect(yield* h.issue(top.id)).toEqual({
              stateId: h.fixture.states.backlog,
              version: 2,
              startedAt: null,
              completedAt: null,
              canceledAt: null,
            });
            expect(yield* h.activity(top.id)).toEqual([
              {
                issueId: top.id,
                kind: "issue.state-derived",
                data: { stateId: h.fixture.states.backlog },
                actorId: h.fixture.actor,
                source: "rest",
              },
            ]);
            expect(yield* h.events()).toEqual([
              expect.objectContaining({ issueId: top.id, version: 2 }),
            ]);
          }),
        ),
      20000,
    );

    test(
      "records nothing when the derived state already matches",
      () =>
        engine.run((h) =>
          Effect.gen(function* () {
            const member = memberOf(h.fixture);
            const tracker = yield* h.insert({ type: "tracker", state: "backlog" });
            const leaf = yield* h.insert({ state: "backlog", parentId: tracker.id });

            yield* h.refresh(member, [leaf.id, null, leaf.id]);

            expect(yield* h.issue(tracker.id)).toMatchObject({
              stateId: h.fixture.states.backlog,
              version: 1,
            });
            expect(yield* h.activity(tracker.id)).toEqual([]);
            expect(yield* h.audits()).toEqual([]);
            expect(yield* h.events()).toEqual([]);
          }),
        ),
      20000,
    );

    test(
      "rolls back the change, audit, activity and event when a later candidate is missing",
      () =>
        engine.run((h) =>
          Effect.gen(function* () {
            const member = memberOf(h.fixture);
            const tracker = yield* h.insert({ type: "tracker", state: "backlog" });
            const leaf = yield* h.insert({ state: "started", parentId: tracker.id });

            const outcome = yield* Effect.exit(h.refresh(member, [leaf.id, id()]));

            expect(Exit.isFailure(outcome)).toBe(true);
            expect(yield* h.issue(tracker.id)).toEqual({
              stateId: h.fixture.states.backlog,
              version: 1,
              startedAt: null,
              completedAt: null,
              canceledAt: null,
            });
            expect(yield* h.activity(tracker.id)).toEqual([]);
            expect(yield* h.audits()).toEqual([]);
            expect(yield* h.events()).toEqual([]);
          }),
        ),
      20000,
    );

    test(
      "rolls back when the caller fails after a successful refresh",
      () =>
        engine.run((h) =>
          Effect.gen(function* () {
            const member = memberOf(h.fixture);
            const tracker = yield* h.insert({ type: "tracker", state: "backlog" });
            const leaf = yield* h.insert({ state: "started", parentId: tracker.id });

            const outcome = yield* Effect.exit(
              h.refresh(member, [leaf.id], Effect.fail("the caller failed")),
            );

            expect(Exit.isFailure(outcome)).toBe(true);
            expect(yield* h.issue(tracker.id)).toMatchObject({
              stateId: h.fixture.states.backlog,
              version: 1,
            });
            expect(yield* h.activity(tracker.id)).toEqual([]);
            expect(yield* h.audits()).toEqual([]);
            expect(yield* h.events()).toEqual([]);
          }),
        ),
      20000,
    );

    test(
      "records an integration refresh as GitHub",
      () =>
        engine.run((h) =>
          Effect.gen(function* () {
            const tracker = yield* h.insert({ type: "tracker", state: "backlog" });
            const leaf = yield* h.insert({ state: "started", parentId: tracker.id });

            yield* h.refresh(memberOf(h.fixture, null), [leaf.id]);

            expect(yield* h.issue(tracker.id)).toMatchObject({
              stateId: h.fixture.states.started,
              version: 2,
            });
            expect(yield* h.activity(tracker.id)).toEqual([
              {
                issueId: tracker.id,
                kind: "issue.state-derived",
                data: { stateId: h.fixture.states.started },
                actorId: null,
                source: "github",
              },
            ]);
            expect(yield* h.audits()).toEqual([
              expect.objectContaining({
                action: "issueStatusChanged",
                actorType: "integration",
                actorId: null,
                actorDisplayName: "GitHub",
                source: "github",
              }),
            ]);
            expect(yield* h.events()).toEqual([
              expect.objectContaining({ actorType: "integration", version: 2 }),
            ]);
          }),
        ),
      20000,
    );
  });
}
