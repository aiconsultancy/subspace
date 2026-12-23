import { describe, expect, test } from "bun:test";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { eq } from "drizzle-orm";
import { Effect, type Scope } from "effect";
import { listAudit } from "../src/audit";
import { auditReaderLayer } from "../src/stores/audit/layer";
import { notificationsLayer } from "../src/stores/notifications/layer";
import {
  countDecisions,
  createDecision,
  getDecision,
  listDecisions,
  listRevisions,
} from "../src/decisions";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import type { SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { listDocuments, readDocument } from "../src/documents";
import type { Member } from "../src/identity";
import { humanApprovalStatus } from "../src/human-approvals";
import { listNotifications, markAllNotifications } from "../src/notifications";
import { listProjectDocuments } from "../src/project-documents/records";
import { listTypes } from "../src/project-documents/types";
import { getRequirements } from "../src/reviews";
import * as postgres from "../src/schema";
import { list as listTodos } from "../src/todos";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];

const id = (n: number) =>
  `00000000-0000-4000-8000-${(0xe00000 + n).toString(16).padStart(12, "0")}`;
const ids = { org: id(1), owner: id(2), nav: id(3), navState: id(4), issue: id(5) };
const missing = id(99);

const organisationRows = [{ id: ids.org, provider: "dev" as const, externalId: "selected-ops" }];
const userRows = [
  {
    id: ids.owner,
    organisationId: ids.org,
    subject: "owner@example.com",
    displayName: "Owner",
    role: "admin" as const,
  },
];
const projectRows = [
  {
    id: ids.nav,
    organisationId: ids.org,
    key: "NAV",
    name: "Navigation",
    leadId: ids.owner,
    createdByUserId: ids.owner,
    defaultStateId: ids.navState,
  },
];
const stateRows = [
  {
    id: ids.navState,
    organisationId: ids.org,
    projectId: ids.nav,
    name: "Todo",
    type: "unstarted" as const,
    position: 1,
    isDefault: true,
  },
];
const issueRows = [
  {
    id: ids.issue,
    organisationId: ids.org,
    projectId: ids.nav,
    number: 1,
    identifier: "NAV-1",
    title: "Login flow",
    summary: "Sign in",
    stateId: ids.navState,
    createdById: ids.owner,
  },
];

type Backend = {
  readonly owner: Effect.Effect<Member, unknown>;
  readonly run: <A, E>(effect: Effect.Effect<A, E, SelectedDatabase>) => Effect.Effect<A, E>;
};

function seedSqlite(db: SqliteDatabase) {
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values(organisationRows);
    yield* db.insert(sqlite.users).values(userRows);
    yield* db.insert(sqlite.projects).values(projectRows);
    yield* db
      .insert(sqlite.states)
      .values(stateRows.map((state) => ({ ...state, ...workflowStateNameValues(state) })));
    yield* db
      .insert(sqlite.issues)
      .values(issueRows.map((row) => ({ ...row, ...issueTextValues(row) })));
  });
}

function seedPostgres(db: PgDb) {
  return Effect.gen(function* () {
    yield* db.insert(postgres.organisations).values(organisationRows);
    yield* db.insert(postgres.users).values(userRows);
    yield* db.insert(postgres.projects).values(projectRows);
    yield* db.insert(postgres.states).values(stateRows);
    yield* db.insert(postgres.issues).values(issueRows);
  });
}

function sqliteBackend(db: SqliteDatabase): Backend {
  const selected = {
    backend: "sqlite" as const,
    ...sqliteIssueActivity(db, () => Effect.void),
  };
  return {
    owner: db
      .select()
      .from(sqlite.users)
      .where(eq(sqlite.users.id, ids.owner))
      .pipe(Effect.map(([row]) => ({ ...row!, source: "rest" as const, relayedCrew: null }))),
    run: (effect) => effect.pipe(Effect.provideService(SelectedDatabase, selected)),
  };
}

function postgresBackend(db: PgDb): Backend {
  return {
    owner: db
      .select()
      .from(postgres.users)
      .where(eq(postgres.users.id, ids.owner))
      .pipe(Effect.map(([row]) => ({ ...row!, source: "rest" as const, relayedCrew: null }))),
    run: (effect) =>
      effect.pipe(Effect.provideService(SelectedDatabase, { backend: "postgres", db })),
  };
}

async function withPostgres<A, E>(use: (db: PgDb) => Effect.Effect<A, E, Scope.Scope>): Promise<A> {
  const fixture = await isolatedDatabase("selected_operations");
  try {
    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* Database;
          return yield* use(db);
        }).pipe(Effect.provide(databaseLayer(fixture.url))),
      ),
    );
  } finally {
    await fixture.drop();
  }
}

function contract(
  harness: (use: (backend: Backend) => Effect.Effect<void, unknown>) => Promise<void>,
) {
  test("reads decisions and their revisions through the selected backend", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.owner;
        expect(yield* b.run(listDecisions(owner, {}))).toEqual({ items: [], nextCursor: null });
        expect(yield* b.run(countDecisions(owner, {}))).toMatchObject({ total: 0 });
        expect(yield* Effect.flip(b.run(getDecision(owner, missing)))).toMatchObject({
          status: 404,
        });
        expect(yield* Effect.flip(b.run(listRevisions(owner, missing, {})))).toMatchObject({
          status: 404,
        });
        const created = yield* b.run(
          createDecision(owner, {
            projectId: ids.nav,
            title: "Use the kiosk route",
            decidedOn: "2026-12-01",
            decision: "Keep the kiosk open late.",
          }),
        );
        expect(yield* b.run(getDecision(owner, created.id))).toMatchObject({
          id: created.id,
          title: "Use the kiosk route",
          status: "proposed",
        });
        expect(yield* b.run(countDecisions(owner, {}))).toMatchObject({ total: 1, proposed: 1 });
        expect(yield* b.run(listDecisions(owner, {}))).toMatchObject({
          items: [{ id: created.id }],
        });
        expect(yield* b.run(listRevisions(owner, created.id, {}))).toMatchObject({
          items: [{ number: 1 }],
        });
      }),
    ));

  test("reads the audit trail, the inbox and the document types through the selected backend", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.owner;
        expect(
          yield* b.run(listAudit(owner, {}).pipe(Effect.provide(auditReaderLayer))),
        ).toMatchObject({
          items: [],
        });
        expect(
          yield* b.run(listNotifications(owner, {}).pipe(Effect.provide(notificationsLayer))),
        ).toEqual({ items: [], nextCursor: null });
        expect(
          yield* b.run(markAllNotifications(owner).pipe(Effect.provide(notificationsLayer))),
        ).toEqual({ count: 0 });
        expect(yield* b.run(listTypes(owner, {}))).toMatchObject({
          items: [{ name: "Delivery Plan", isActive: true }],
          canManage: true,
        });
      }),
    ));

  test("reads issues, documents, todos, approvals and requirements through the selected backend", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.owner;
        expect(yield* b.run(listDocuments(owner, "NAV-1", {}))).toEqual({
          items: [],
          nextCursor: null,
        });
        expect(yield* Effect.flip(b.run(readDocument(owner, "NAV-DOC-9")))).toMatchObject({
          status: 404,
        });
        expect(yield* b.run(listTodos(owner, "NAV-1"))).toEqual({ items: [], nextCursor: null });
        expect(yield* b.run(humanApprovalStatus(owner, "NAV-1"))).toMatchObject({
          items: [],
          allMet: true,
        });
        expect(yield* Effect.flip(b.run(humanApprovalStatus(owner, "NAV-404")))).toMatchObject({
          status: 404,
        });
        expect(yield* b.run(getRequirements(owner, "NAV"))).toHaveProperty("kinds");
        expect(
          yield* b.run(listProjectDocuments(owner, "NAV", { limit: 10 }, false)),
        ).toMatchObject({ items: [] });
      }),
    ));
}

describe("SQLite selected operations", () => {
  contract((use) =>
    withSqlite((db) => seedSqlite(db).pipe(Effect.andThen(use(sqliteBackend(db))))),
  );
});

describe.skipIf(!testDatabase)("PostgreSQL selected operations", () => {
  contract((use) =>
    withPostgres((db) => seedPostgres(db).pipe(Effect.andThen(use(postgresBackend(db))))),
  );
});
