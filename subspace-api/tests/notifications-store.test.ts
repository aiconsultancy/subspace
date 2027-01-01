import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { Effect, Exit } from "effect";
import { listAuditWith } from "../src/audit";
import { Database, databaseLayer } from "../src/db";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import {
  chooseSubscriptionWith,
  listNotificationsWith,
  listSubscribersWith,
  markAllNotificationsWith,
  markNotificationWith,
  unreadCountsWith,
} from "../src/notifications";
import * as postgres from "../src/schema";
import type { AuditActor, AuditStore } from "../src/stores/audit/contract";
import { postgresAuditStore } from "../src/stores/audit/postgres";
import { sqliteAuditStore } from "../src/stores/audit/sqlite";
import type { NotificationStore } from "../src/stores/notifications/contract";
import { postgresNotificationStore } from "../src/stores/notifications/postgres";
import { sqliteNotificationStore } from "../src/stores/notifications/sqlite";
import type { isolatedDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];
type PostgresDatabase = Awaited<ReturnType<typeof isolatedDatabase>>;
type AuditQuery = Parameters<typeof listAuditWith>[2];
type NotificationType = (typeof postgres.issueNotifications.$inferInsert)["type"];

type Access = { readonly store: NotificationStore; readonly audit: AuditStore };

type Backend = {
  seed(): Promise<Fixture>;
  tieTimes(first: string, second: string): Promise<unknown>;
  run<A>(use: (access: Access) => Effect.Effect<A, unknown>): Promise<A>;
  close(): Promise<void>;
};

type Ids = {
  readonly org: string;
  readonly otherOrg: string;
  readonly ada: string;
  readonly grace: string;
  readonly ben: string;
  readonly elodie: string;
  readonly zed: string;
  readonly cara: string;
  readonly foreign: string;
  readonly navProject: string;
  readonly opsProject: string;
  readonly foreignProject: string;
  readonly nav1: string;
  readonly nav2: string;
  readonly ops1: string;
  readonly foreignIssue: string;
  readonly comment: string;
  readonly n1: string;
  readonly n2: string;
  readonly n3: string;
  readonly n4: string;
  readonly n5: string;
  readonly g1: string;
  readonly f1: string;
};

type Fixture = {
  readonly ids: Ids;
  readonly ada: AuditActor;
  readonly grace: AuditActor;
  readonly foreign: AuditActor;
};

const id = () => crypto.randomUUID();
const base = Date.UTC(2026, 11, 2, 9, 0, 0);
const minute = (count: number) => new Date(base + count * 60_000);

const humanActor = (
  organisationId: string,
  actorId: string,
  displayName: string,
  role: AuditActor["role"],
): AuditActor => ({
  id: actorId,
  organisationId,
  displayName,
  role,
  agentRank: null,
  agentFleetId: null,
  source: "rest",
});

/**
 * One organisation with two projects and a caller with a private inbox, and a foreign
 * organisation with its own project, issue and notification. Each call makes fresh identifiers,
 * so tests in one database do not share rows.
 */
function scenario() {
  const ids: Ids = {
    org: id(),
    otherOrg: id(),
    ada: id(),
    grace: id(),
    ben: id(),
    elodie: id(),
    zed: id(),
    cara: id(),
    foreign: id(),
    navProject: id(),
    opsProject: id(),
    foreignProject: id(),
    nav1: id(),
    nav2: id(),
    ops1: id(),
    foreignIssue: id(),
    comment: id(),
    n1: id(),
    n2: id(),
    n3: id(),
    n4: id(),
    n5: id(),
    g1: id(),
    f1: id(),
  };
  const navState = id();
  const opsState = id();
  const foreignState = id();
  const org = ids.org;
  const otherOrg = ids.otherOrg;
  const agentId = id();
  const notice = (fields: {
    readonly id: string;
    readonly organisationId?: string;
    readonly userId: string;
    readonly issueId: string;
    readonly projectId: string;
    readonly type: NotificationType;
    readonly createdAt: Date;
    readonly title: string;
    readonly body?: string;
    readonly commentId?: string | null;
    readonly actorUserId?: string | null;
    readonly readAt?: Date | null;
  }) =>
    ({
      organisationId: org,
      changeId: id(),
      actorUserId: ids.grace,
      commentId: null,
      readAt: null,
      body: "Grace Member commented on an issue you follow.",
      ...fields,
    }) satisfies typeof postgres.issueNotifications.$inferInsert;
  const rows = {
    organisations: [
      { id: org, provider: "dev", externalId: `notifications-${org}` },
      { id: otherOrg, provider: "dev", externalId: `notifications-${otherOrg}` },
    ] satisfies (typeof postgres.organisations.$inferInsert)[],
    users: [
      {
        id: ids.ada,
        organisationId: org,
        subject: `${ids.ada}@example.com`,
        displayName: "Ada Human",
        role: "admin",
      },
      {
        id: ids.grace,
        organisationId: org,
        subject: `${ids.grace}@example.com`,
        displayName: "Grace Member",
      },
      {
        id: ids.ben,
        organisationId: org,
        subject: `${ids.ben}@example.com`,
        displayName: "Ben Watcher",
      },
      {
        id: ids.elodie,
        organisationId: org,
        subject: `${ids.elodie}@example.com`,
        displayName: "Élodie Watcher",
      },
      {
        id: ids.zed,
        organisationId: org,
        subject: `${ids.zed}@example.com`,
        displayName: "Zed Inactive",
        active: false,
      },
      {
        id: ids.cara,
        organisationId: org,
        subject: `${ids.cara}@example.com`,
        displayName: "Cara Quiet",
      },
      {
        id: agentId,
        organisationId: org,
        subject: `${agentId}@example.com`,
        displayName: "Example Agent",
        agentRank: "captain",
        agentFleet: "example",
        agentModel: "example-model",
        registeredById: ids.ada,
      },
      {
        id: ids.foreign,
        organisationId: otherOrg,
        subject: `${ids.foreign}@example.com`,
        displayName: "Sam Foreign",
        role: "admin",
      },
    ] satisfies (typeof postgres.users.$inferInsert)[],
    projects: [
      {
        id: ids.navProject,
        organisationId: org,
        key: "NAV",
        name: "Navigation",
        leadId: ids.ada,
        createdByUserId: ids.ada,
        defaultStateId: navState,
      },
      {
        id: ids.opsProject,
        organisationId: org,
        key: "OPS",
        name: "Operations",
        leadId: ids.ada,
        createdByUserId: ids.ada,
        defaultStateId: opsState,
      },
      {
        id: ids.foreignProject,
        organisationId: otherOrg,
        key: "FOR",
        name: "Foreign",
        leadId: ids.foreign,
        createdByUserId: ids.foreign,
        defaultStateId: foreignState,
      },
    ] satisfies (typeof postgres.projects.$inferInsert)[],
    states: [
      {
        id: navState,
        organisationId: org,
        projectId: ids.navProject,
        name: "Todo",
        type: "unstarted",
        position: 0,
      },
      {
        id: opsState,
        organisationId: org,
        projectId: ids.opsProject,
        name: "Todo",
        type: "unstarted",
        position: 0,
      },
      {
        id: foreignState,
        organisationId: otherOrg,
        projectId: ids.foreignProject,
        name: "Todo",
        type: "unstarted",
        position: 0,
      },
    ] satisfies (typeof postgres.states.$inferInsert)[],
    issues: [
      {
        id: ids.nav1,
        organisationId: org,
        projectId: ids.navProject,
        createdById: ids.ada,
        stateId: navState,
        assigneeId: ids.grace,
        title: "Write the report",
        summary: "Draft the navigation report.",
        identifier: "NAV-1",
        number: 1,
        version: 1,
      },
      {
        id: ids.nav2,
        organisationId: org,
        projectId: ids.navProject,
        createdById: ids.ada,
        stateId: navState,
        title: "Review the report",
        summary: "Review the navigation report.",
        identifier: "NAV-2",
        number: 2,
        version: 1,
      },
      {
        id: ids.ops1,
        organisationId: org,
        projectId: ids.opsProject,
        createdById: ids.ada,
        stateId: opsState,
        title: "Rotate the keys",
        summary: "Rotate the operations keys.",
        identifier: "OPS-1",
        number: 1,
        version: 1,
      },
      {
        id: ids.foreignIssue,
        organisationId: otherOrg,
        projectId: ids.foreignProject,
        createdById: ids.foreign,
        stateId: foreignState,
        title: "Foreign work",
        summary: "Belongs to another organisation.",
        identifier: "FOR-1",
        number: 1,
        version: 1,
      },
    ] satisfies (typeof postgres.issues.$inferInsert)[],
    subscriptions: [
      {
        organisationId: org,
        issueId: ids.nav1,
        userId: ids.ada,
        subscribed: true,
        explicitChoice: false,
      },
      {
        organisationId: org,
        issueId: ids.nav1,
        userId: ids.grace,
        subscribed: true,
        explicitChoice: true,
      },
      {
        organisationId: org,
        issueId: ids.nav1,
        userId: ids.ben,
        subscribed: true,
        explicitChoice: false,
      },
      {
        organisationId: org,
        issueId: ids.nav1,
        userId: ids.elodie,
        subscribed: true,
        explicitChoice: true,
      },
      {
        organisationId: org,
        issueId: ids.nav1,
        userId: ids.zed,
        subscribed: true,
        explicitChoice: false,
      },
      {
        organisationId: org,
        issueId: ids.nav1,
        userId: ids.cara,
        subscribed: false,
        explicitChoice: true,
      },
      {
        organisationId: otherOrg,
        issueId: ids.foreignIssue,
        userId: ids.foreign,
        subscribed: true,
        explicitChoice: false,
      },
    ] satisfies (typeof postgres.issueSubscriptions.$inferInsert)[],
    notifications: [
      notice({
        id: ids.n1,
        userId: ids.ada,
        issueId: ids.nav1,
        projectId: ids.navProject,
        type: "issueCommentAdded",
        createdAt: minute(1),
        actorUserId: ids.zed,
        title: "Write the report",
      }),
      notice({
        id: ids.n2,
        userId: ids.ada,
        issueId: ids.nav2,
        projectId: ids.navProject,
        type: "mentioned",
        createdAt: minute(2),
        title: "Review the report",
        commentId: ids.comment,
        actorUserId: null,
        body: "Example integration mentioned you.",
      }),
      notice({
        id: ids.n3,
        userId: ids.ada,
        issueId: ids.ops1,
        projectId: ids.opsProject,
        type: "issueStateChanged",
        createdAt: minute(3),
        title: "Rotate the keys",
        readAt: minute(3),
        body: "Grace Member changed the state of an issue you follow.",
      }),
      notice({
        id: ids.n4,
        userId: ids.ada,
        issueId: ids.nav1,
        projectId: ids.navProject,
        type: "issueAssigned",
        createdAt: minute(4),
        actorUserId: agentId,
        title: "Write the report",
      }),
      notice({
        id: ids.n5,
        userId: ids.ada,
        issueId: ids.ops1,
        projectId: ids.opsProject,
        type: "issueCommentAdded",
        createdAt: minute(5),
        actorUserId: id(),
        title: "Rotate the keys",
      }),
      notice({
        id: ids.g1,
        userId: ids.grace,
        issueId: ids.nav1,
        projectId: ids.navProject,
        type: "issueCommentAdded",
        createdAt: minute(4),
        title: "Write the report",
      }),
      notice({
        id: ids.f1,
        organisationId: otherOrg,
        userId: ids.foreign,
        issueId: ids.foreignIssue,
        projectId: ids.foreignProject,
        type: "mentioned",
        createdAt: minute(4),
        title: "Foreign work",
      }),
    ] satisfies (typeof postgres.issueNotifications.$inferInsert)[],
  };
  return {
    rows,
    fixture: {
      ids,
      ada: humanActor(org, ids.ada, "Ada Human", "admin"),
      grace: humanActor(org, ids.grace, "Grace Member", "member"),
      foreign: humanActor(otherOrg, ids.foreign, "Sam Foreign", "admin"),
    } satisfies Fixture,
  };
}

type Rows = ReturnType<typeof scenario>["rows"];

function seedSqlite(db: SqliteDatabase, rows: Rows) {
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values(rows.organisations);
    yield* db.insert(sqlite.users).values(
      rows.users.map((user) => ({
        ...user,
        ...(user.agentRank && agentNameValues({ name: user.displayName })),
      })),
    );
    yield* db.insert(sqlite.projects).values(rows.projects);
    yield* db
      .insert(sqlite.states)
      .values(rows.states.map((state) => ({ ...state, ...workflowStateNameValues(state) })));
    yield* db
      .insert(sqlite.issues)
      .values(rows.issues.map((issue) => ({ ...issue, ...issueTextValues(issue) })));
    yield* db.insert(sqlite.issueSubscriptions).values(rows.subscriptions);
    yield* db.insert(sqlite.issueNotifications).values(rows.notifications);
  });
}

function seedPostgres(db: PgDb, rows: Rows) {
  return Effect.gen(function* () {
    yield* db.insert(postgres.organisations).values(rows.organisations);
    yield* db.insert(postgres.users).values(rows.users);
    yield* db.insert(postgres.projects).values(rows.projects);
    yield* db.insert(postgres.states).values(rows.states);
    yield* db.insert(postgres.issues).values(rows.issues);
    yield* db.insert(postgres.issueSubscriptions).values(rows.subscriptions);
    yield* db.insert(postgres.issueNotifications).values(rows.notifications);
  });
}

/** The same store with each audit write dying after its state change, so the two must roll back together. */
function failingAudit(store: NotificationStore): NotificationStore {
  return {
    ...store,
    transaction: (work) =>
      store.transaction((writes) =>
        work({ ...writes, audit: () => Effect.die(new Error("The audit write failed.")) }),
      ),
  };
}

async function sqliteBackend(): Promise<Backend> {
  const { path, drop } = await isolatedSqliteDatabase();
  const withDatabase = <A>(use: (db: SqliteDatabase) => Effect.Effect<A, unknown>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(path), use)));
  return {
    seed: () => {
      const { rows, fixture } = scenario();
      return withDatabase((db) => seedSqlite(db, rows)).then(() => fixture);
    },
    run: (use) =>
      withDatabase((db) =>
        use({ store: sqliteNotificationStore(db), audit: sqliteAuditStore(db) }),
      ),
    tieTimes: (first, second) =>
      withDatabase((db) =>
        db
          .update(sqlite.issueNotifications)
          .set({ createdAt: minute(5) })
          .where(inArray(sqlite.issueNotifications.id, [first, second])),
      ),
    close: drop,
  };
}

async function postgresBackend(database: PostgresDatabase): Promise<Backend> {
  const layer = databaseLayer(database.url, 4);
  const run = <A>(program: Effect.Effect<A, unknown, Database>) =>
    Effect.runPromise(program.pipe(Effect.provide(layer)));
  return {
    seed: () => {
      const { rows, fixture } = scenario();
      return run(Effect.flatMap(Database, (db) => seedPostgres(db, rows))).then(() => fixture);
    },
    run: (use) =>
      run(
        Effect.flatMap(Database, (db) =>
          use({ store: postgresNotificationStore(db), audit: postgresAuditStore(db) }),
        ),
      ),
    tieTimes: (first, second) =>
      database.client.query(
        `update issue_notifications set created_at = $1::timestamptz
          + case when id = $2 then interval '100 microseconds' else interval '900 microseconds' end
          where id in ($2, $3)`,
        [minute(5), first, second],
      ),
    close: () => database.drop(),
  };
}

const unreadIds = (backend: Backend, actor: AuditActor) =>
  backend
    .run(({ store }) => listNotificationsWith(store, actor, { unreadOnly: true }))
    .then(({ items }) => items.map(({ id }) => id));

const auditRows = (backend: Backend, actor: AuditActor, input: AuditQuery) =>
  backend.run(({ audit }) => listAuditWith(audit, actor, input)).then(({ items }) => items);

function notificationStoreTests(open: () => Promise<Backend>) {
  let backend: Backend;

  beforeAll(async () => {
    backend = await open();
  });
  afterAll(async () => {
    await backend.close();
  });

  test("lists each caller's private inbox newest first, filtered and paged by cursor", async () => {
    const { ids, ada, grace } = await backend.seed();
    const inbox = await backend.run(({ store }) => listNotificationsWith(store, ada, {}));
    expect(inbox.items.map(({ id }) => id)).toEqual([ids.n5, ids.n4, ids.n3, ids.n2, ids.n1]);
    expect(inbox.nextCursor).toBeNull();
    expect(await unreadIds(backend, ada)).toEqual([ids.n5, ids.n4, ids.n2, ids.n1]);

    const first = await backend.run(({ store }) => listNotificationsWith(store, ada, { limit: 2 }));
    expect(first.items.map(({ id }) => id)).toEqual([ids.n5, ids.n4]);
    expect(first.nextCursor).not.toBeNull();
    const second = await backend.run(({ store }) =>
      listNotificationsWith(store, ada, { limit: 2, cursor: first.nextCursor! }),
    );
    expect(second.items.map(({ id }) => id)).toEqual([ids.n3, ids.n2]);
    const third = await backend.run(({ store }) =>
      listNotificationsWith(store, ada, { limit: 2, cursor: second.nextCursor! }),
    );
    expect(third.items.map(({ id }) => id)).toEqual([ids.n1]);
    expect(third.nextCursor).toBeNull();

    const mention = inbox.items.find(({ id }) => id === ids.n2)!;
    expect(mention).toMatchObject({
      type: "mentioned",
      isRead: false,
      relatedEntityType: "IssueComment",
      relatedEntityId: ids.comment,
      actionUrl: `/api/v1/issue-comments/${ids.comment}/location`,
      issueId: ids.nav2,
      commentId: ids.comment,
      actorUserId: null,
      actorKind: null,
    });
    expect(inbox.items.find(({ id }) => id === ids.n3)).toMatchObject({
      isRead: true,
      relatedEntityType: "Issue",
      actionUrl: `/api/v1/issues/${ids.ops1}`,
    });

    const graces = await backend.run(({ store }) => listNotificationsWith(store, grace, {}));
    expect(graces.items.map(({ id }) => id)).toEqual([ids.g1]);
  });

  test("marks one notification read and unread, and repeating a mark writes nothing", async () => {
    const { ids, ada } = await backend.seed();
    const mark = (read: boolean) =>
      backend.run(({ store }) => markNotificationWith(store, ada, ids.n1, read));
    const auditActions = async () =>
      (await auditRows(backend, ada, { entityType: "IssueNotification", entityId: ids.n1 }))
        .map(({ action }) => action)
        .sort();

    expect(await mark(true)).toMatchObject({ id: ids.n1, isRead: true });
    expect(await mark(true)).toMatchObject({ id: ids.n1, isRead: true });
    expect(await auditActions()).toEqual(["notificationRead"]);

    expect(await mark(false)).toMatchObject({ id: ids.n1, isRead: false });
    expect(await mark(false)).toMatchObject({ id: ids.n1, isRead: false });
    expect(await auditActions()).toEqual(["notificationRead", "notificationUnread"]);

    const [read] = (
      await auditRows(backend, ada, { entityType: "IssueNotification", entityId: ids.n1 })
    ).filter(({ action }) => action === "notificationRead");
    expect(read).toMatchObject({
      actorId: ada.id,
      actorType: "human",
      entityType: "IssueNotification",
      entityId: ids.n1,
      projectId: ids.navProject,
      changes: { issueId: ids.nav1, isRead: true },
    });
  });

  test("combines inbox filters and binds the cursor to their effective values", async () => {
    const { ids, ada } = await backend.seed();
    const list = (query: Parameters<typeof listNotificationsWith>[2]) =>
      backend.run(({ store }) => listNotificationsWith(store, ada, query));
    const itemIds = async (query: Parameters<typeof list>[0]) =>
      (await list(query)).items.map(({ id }) => id);
    expect(await itemIds({ types: ["issueAssigned"] })).toEqual([ids.n4]);
    expect(await itemIds({ from: "people" })).toEqual([ids.n3, ids.n1]);
    expect(await itemIds({ from: "agents" })).toEqual([ids.n5, ids.n4, ids.n2]);
    expect(await itemIds({ important: true })).toEqual([ids.n4, ids.n3, ids.n2, ids.n1]);
    expect(await itemIds({ important: false })).toEqual([ids.n5, ids.n4, ids.n3, ids.n2, ids.n1]);
    const filters = {
      types: ["mentioned", "issueAssigned"],
      from: "agents",
      important: true,
    } as const;
    const first = await list({ ...filters, limit: 1 });
    expect(first.items).toMatchObject([{ id: ids.n4, actorKind: "agent" }]);
    const cursor = first.nextCursor!;
    expect(cursor).toBeString();
    expect(
      await list({ ...filters, cursor, types: ["issueAssigned", "mentioned", "mentioned"] }),
    ).toMatchObject({ items: [{ id: ids.n2, actorKind: null }], nextCursor: null });
    for (const change of [
      { types: ["mentioned"] },
      { from: "people" },
      { important: false },
      { unreadOnly: true },
    ] as const) {
      await expect(list({ ...filters, ...change, cursor })).rejects.toMatchObject({ status: 400 });
    }
  });

  test("counts and marks unread groups including inactive and missing senders", async () => {
    const { ids, ada, grace } = await backend.seed();
    const counts = (filters = {} as Parameters<typeof unreadCountsWith>[2]) =>
      backend.run(({ store }) => unreadCountsWith(store, ada, filters));
    const mark = (filters?: Parameters<typeof markAllNotificationsWith>[2]) =>
      backend.run(({ store }) => markAllNotificationsWith(store, ada, filters));
    expect(await counts()).toEqual({
      total: 4,
      groups: [
        { type: "issueAssigned", from: "agents", count: 1 },
        { type: "issueCommentAdded", from: "agents", count: 1 },
        { type: "issueCommentAdded", from: "people", count: 1 },
        { type: "mentioned", from: "agents", count: 1 },
      ],
    });
    const filters = { types: ["issueCommentAdded"], from: "people", important: true } as const;
    expect(await counts(filters)).toEqual({
      total: 1,
      groups: [{ type: "issueCommentAdded", from: "people", count: 1 }],
    });
    expect(await mark(filters)).toEqual({ count: 1 });
    expect(await counts(filters)).toEqual({ total: 0, groups: [] });
    expect(await unreadIds(backend, ada)).toEqual([ids.n5, ids.n4, ids.n2]);
    expect(await unreadIds(backend, grace)).toEqual([ids.g1]);
    const importantAgents = { from: "agents", important: true, unreadOnly: true } as const;
    const listed = await backend.run(({ store }) =>
      listNotificationsWith(store, ada, importantAgents),
    );
    expect(listed.items.map(({ id }) => id)).toEqual([ids.n4, ids.n2]);
    expect(await counts(importantAgents)).toEqual({
      total: 2,
      groups: [
        { type: "issueAssigned", from: "agents", count: 1 },
        { type: "mentioned", from: "agents", count: 1 },
      ],
    });
    expect(await mark(importantAgents)).toEqual({ count: 2 });
    expect(await unreadIds(backend, ada)).toEqual([ids.n5]);
    expect(await mark()).toEqual({ count: 1 });
    expect(await counts()).toEqual({ total: 0, groups: [] });
  });

  test("pages through a tie within one millisecond in ID order", async () => {
    const { ids, ada } = await backend.seed();
    const tied: [string, string] = [ids.n4, ids.n5];
    const [first, second] = tied.sort();
    await backend.tieTimes(first, second);
    const list = (query: Parameters<typeof listNotificationsWith>[2]) =>
      backend.run(({ store }) => listNotificationsWith(store, ada, query));
    const page = await list({ limit: 1 });
    expect(page.items.map(({ id }) => id)).toEqual([first]);
    expect(page.nextCursor).toBeString();
    const next = await list({ limit: 2, cursor: page.nextCursor! });
    expect(next.items.map(({ id }) => id)).toEqual([second, ids.n3]);
  });

  test("accepts a notification identifier in any letter case", async () => {
    const { ids, ada } = await backend.seed();
    expect(
      await backend.run(({ store }) =>
        markNotificationWith(store, ada, ids.n4.toUpperCase(), true),
      ),
    ).toMatchObject({ id: ids.n4, isRead: true });
    expect(await unreadIds(backend, ada)).toEqual([ids.n5, ids.n2, ids.n1]);
  });

  test("refuses another member's notification as not found and leaves it unchanged", async () => {
    const { ids, ada, grace, foreign } = await backend.seed();
    await expect(
      backend.run(({ store }) => markNotificationWith(store, grace, ids.n1, true)),
    ).rejects.toMatchObject({ status: 404, detail: "Notification not found." });
    await expect(
      backend.run(({ store }) => markNotificationWith(store, foreign, ids.n1, false)),
    ).rejects.toMatchObject({ status: 404, detail: "Notification not found." });
    expect(await unreadIds(backend, ada)).toEqual([ids.n5, ids.n4, ids.n2, ids.n1]);
    expect(
      await backend.run(({ store }) => listNotificationsWith(store, foreign, {})),
    ).toMatchObject({ items: [expect.objectContaining({ id: ids.f1 })] });
  });

  test("marks the inbox read in bulk with one audit row per project", async () => {
    const { ids, ada, grace } = await backend.seed();
    expect(await backend.run(({ store }) => markAllNotificationsWith(store, ada))).toEqual({
      count: 4,
    });
    expect(await unreadIds(backend, ada)).toEqual([]);

    const bulk = await auditRows(backend, ada, { entityType: "NotificationInbox" });
    expect(bulk.map(({ action }) => action)).toEqual([
      "notificationsAllRead",
      "notificationsAllRead",
    ]);
    expect(
      new Map(bulk.map(({ projectId, changes }) => [projectId, changes.count] as const)),
    ).toEqual(
      new Map([
        [ids.navProject, 3],
        [ids.opsProject, 1],
      ]),
    );

    expect(await backend.run(({ store }) => markAllNotificationsWith(store, ada))).toEqual({
      count: 0,
    });
    expect(await auditRows(backend, ada, { entityType: "NotificationInbox" })).toHaveLength(2);
    expect(await unreadIds(backend, grace)).toEqual([ids.g1]);
  });

  test("chooses a subscription, writing nothing for a repeated choice and one audit row per change", async () => {
    const { ids, ada } = await backend.seed();
    const choose = (reference: string, subscribed: boolean) =>
      backend.run(({ store }) => chooseSubscriptionWith(store, ada, reference, subscribed));

    expect(await choose(ids.nav1, true)).toEqual({
      issueId: ids.nav1,
      subscribed: true,
      explicitChoice: true,
    });
    expect(await choose(ids.nav1, true)).toEqual({
      issueId: ids.nav1,
      subscribed: true,
      explicitChoice: true,
    });
    expect(await choose(ids.nav2.toUpperCase(), true)).toEqual({
      issueId: ids.nav2,
      subscribed: true,
      explicitChoice: true,
    });
    expect(await choose(ids.nav2, true)).toEqual({
      issueId: ids.nav2,
      subscribed: true,
      explicitChoice: true,
    });
    expect(await choose("NAV-2", false)).toEqual({
      issueId: ids.nav2,
      subscribed: false,
      explicitChoice: true,
    });
    expect(await choose(ids.nav2, false)).toEqual({
      issueId: ids.nav2,
      subscribed: false,
      explicitChoice: true,
    });

    const audits = await auditRows(backend, ada, { entityType: "IssueSubscription" });
    expect(audits.map(({ entityId }) => entityId).sort()).toEqual(
      [`${ids.nav1}:${ids.ada}`, `${ids.nav2}:${ids.ada}`, `${ids.nav2}:${ids.ada}`].sort(),
    );
    expect(audits.find(({ changes }) => changes.subscribed === false)).toMatchObject({
      changes: { subscribed: false, explicitChoice: true },
      projectId: ids.navProject,
    });
  });

  test("lists active subscribers of an issue in its organisation, ordered by display name", async () => {
    const { ids, grace } = await backend.seed();
    const subscribers = await backend.run(({ store }) =>
      listSubscribersWith(store, grace, ids.nav1.toUpperCase(), {}),
    );
    expect(subscribers.items.map(({ userId }) => userId)).toEqual([
      ids.ada,
      ids.ben,
      ids.grace,
      ids.elodie,
    ]);
    expect(subscribers.items[0]).toMatchObject({
      userId: ids.ada,
      displayName: "Ada Human",
      kind: "human",
      isFormerMember: false,
    });

    const firstPage = await backend.run(({ store }) =>
      listSubscribersWith(store, grace, ids.nav1, { limit: 2 }),
    );
    expect(firstPage.items.map(({ userId }) => userId)).toEqual([ids.ada, ids.ben]);
    const secondPage = await backend.run(({ store }) =>
      listSubscribersWith(store, grace, ids.nav1, { limit: 2, cursor: firstPage.nextCursor! }),
    );
    expect(secondPage.items.map(({ userId }) => userId)).toEqual([ids.grace, ids.elodie]);
    expect(secondPage.nextCursor).toBeNull();
  });

  test("refuses unknown and foreign issues before changing any subscription", async () => {
    const { ids, ada } = await backend.seed();
    await expect(
      backend.run(({ store }) => chooseSubscriptionWith(store, ada, ids.foreignIssue, true)),
    ).rejects.toMatchObject({ status: 404, detail: "Issue not found." });
    await expect(
      backend.run(({ store }) => chooseSubscriptionWith(store, ada, "FOR-1", true)),
    ).rejects.toMatchObject({ status: 404, detail: "Issue not found." });
    await expect(
      backend.run(({ store }) => chooseSubscriptionWith(store, ada, "NAV-404", true)),
    ).rejects.toMatchObject({ status: 404, detail: "Issue not found." });
    await expect(
      backend.run(({ store }) => listSubscribersWith(store, ada, ids.foreignIssue, {})),
    ).rejects.toMatchObject({ status: 404, detail: "Issue not found." });
    await expect(
      backend.run(({ store }) => listSubscribersWith(store, ada, "FOR-1", {})),
    ).rejects.toMatchObject({ status: 404, detail: "Issue not found." });
    expect(await auditRows(backend, ada, { entityType: "IssueSubscription" })).toEqual([]);
  });

  test("rolls each state change back with its audit row when the audit write fails", async () => {
    const { ids, ada } = await backend.seed();
    const failed = (program: (store: NotificationStore) => Effect.Effect<unknown, unknown>) =>
      backend.run(({ store }) => Effect.exit(program(failingAudit(store))));

    expect(
      Exit.isFailure(await failed((store) => markNotificationWith(store, ada, ids.n1, true))),
    ).toBe(true);
    expect(await unreadIds(backend, ada)).toContain(ids.n1);
    expect(
      await auditRows(backend, ada, { entityType: "IssueNotification", entityId: ids.n1 }),
    ).toEqual([]);
    expect(
      await backend.run(({ store }) => markNotificationWith(store, ada, ids.n1, true)),
    ).toMatchObject({ isRead: true });
    expect(
      await auditRows(backend, ada, { entityType: "IssueNotification", entityId: ids.n1 }),
    ).toHaveLength(1);

    expect(Exit.isFailure(await failed((store) => markAllNotificationsWith(store, ada)))).toBe(
      true,
    );
    expect(await unreadIds(backend, ada)).toEqual([ids.n5, ids.n4, ids.n2]);
    expect(await auditRows(backend, ada, { entityType: "NotificationInbox" })).toEqual([]);

    expect(
      Exit.isFailure(await failed((store) => chooseSubscriptionWith(store, ada, ids.nav2, true))),
    ).toBe(true);
    expect(
      await backend.run(({ store }) => listSubscribersWith(store, ada, ids.nav2, {})),
    ).toMatchObject({ items: [] });
    expect(
      Exit.isFailure(await failed((store) => chooseSubscriptionWith(store, ada, ids.nav1, true))),
    ).toBe(true);
    expect(
      await backend.run(({ store }) => chooseSubscriptionWith(store, ada, ids.nav1, true)),
    ).toEqual({ issueId: ids.nav1, subscribed: true, explicitChoice: true });
    expect(await auditRows(backend, ada, { entityType: "IssueSubscription" })).toHaveLength(1);
  });
}

describe("notification store on a migrated SQLite file", () => {
  notificationStoreTests(sqliteBackend);
});

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "notification store on a fresh PostgreSQL database",
  () => {
    let database: PostgresDatabase;
    let backend: Backend;
    notificationStoreTests(async () => {
      database = await (await import("./entra-stack")).isolatedDatabase("notifications_store");
      backend = await postgresBackend(database);
      return backend;
    });

    const saved = async () => {
      const marks = await database.client.query("select id, read_at from issue_notifications");
      const follows = await database.client.query("select * from issue_subscriptions");
      return [marks.rows, follows.rows];
    };

    test.each<
      [
        string,
        (
          store: NotificationStore,
          { ids, ada }: Awaited<ReturnType<Backend["seed"]>>,
        ) => Effect.Effect<unknown, unknown>,
      ]
    >([
      ["a read mark", (store, { ids, ada }) => markNotificationWith(store, ada, ids.n1, true)],
      ["marking all read", (store, { ada }) => markAllNotificationsWith(store, ada)],
      ["a follow", (store, { ids, ada }) => chooseSubscriptionWith(store, ada, ids.nav2, true)],
    ])(
      "%s sees membership deactivated while waiting for the organisation lock",
      async (_name, write) => {
        const { acrossOrganisationLock } = await import("./entra-stack");
        const seeded = await backend.seed();
        const { ids } = seeded;
        await database.client.query(
          "update organisations set initiative_access_mode = 'scoped' where id = $1",
          [ids.org],
        );
        const before = await saved();
        const result = await acrossOrganisationLock(
          database.url,
          ids.org,
          () => backend.run(({ store }) => Effect.flip(write(store, seeded))),
          () => database.client.query("update users set active = false where id = $1", [ids.ada]),
        );
        expect(result).toMatchObject({ status: 403, detail: "This membership is inactive." });
        expect(await saved()).toEqual(before);
      },
    );

    test("read marks and follows run beside an organisation reader", async () => {
      const { ids, ada, grace } = await backend.seed();
      await database.client.query("begin");
      try {
        await database.client.query("select id from organisations where id = $1 for share", [
          ids.org,
        ]);
        await Effect.runPromise(
          Effect.gen(function* () {
            const updates: string[] = [];
            const db = yield* PgDrizzle.make().pipe(
              Effect.provide(
                PgDrizzle.EffectLogger.layerFromDrizzle({
                  logQuery: (sql) => {
                    if (/^update "issue_notifications".*returning/i.test(sql)) updates.push(sql);
                  },
                }),
              ),
              Effect.provide(PgDrizzle.DefaultServices),
            );
            yield* db.execute("set lock_timeout = '2s'", "objects");
            const store = postgresNotificationStore(db);
            const marked = yield* markNotificationWith(store, grace, ids.g1, true);
            expect(marked.isRead).toBe(true);
            const bulk = yield* Effect.all(
              [
                markAllNotificationsWith(store, ada),
                markAllNotificationsWith(store, ada, { types: ["mentioned"] }),
              ],
              { concurrency: 2 },
            ).pipe(Effect.timeout("5 seconds"));
            expect(bulk.reduce((count, result) => count + result.count, 0)).toBe(4);
            expect(updates).toHaveLength(2);
            for (const statement of updates)
              expect(statement).toMatch(
                /order by "issue_notifications"\."id"(?: asc)? for update/i,
              );
            expect(yield* chooseSubscriptionWith(store, grace, ids.nav1, false)).toMatchObject({
              issueId: ids.nav1,
              subscribed: false,
            });
          }).pipe(Effect.provide(databaseLayer(database.url, 2))),
        );
        expect(await unreadIds(backend, ada)).toEqual([]);
        const audits = await auditRows(backend, ada, { entityType: "NotificationInbox" });
        const markedByProject = new Map<string | null, number>();
        for (const { projectId, changes } of audits)
          markedByProject.set(
            projectId,
            (markedByProject.get(projectId) ?? 0) + Number(changes.count),
          );
        expect(markedByProject).toEqual(
          new Map([
            [ids.navProject, 3],
            [ids.opsProject, 1],
          ]),
        );
      } finally {
        await database.client.query("rollback");
      }
    });
  },
);
