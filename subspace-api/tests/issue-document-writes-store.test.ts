import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { Effect, type Scope } from "effect";
import { changeDocument, createDocument } from "../src/documents";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import type { SqliteDatabase } from "../src/db/sqlite";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import { sqliteComparisonKey } from "../src/db/sqlite-lowercase";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import { lockInitiativeWrites } from "../src/organisation-lock";
import * as postgres from "../src/schema";
import { docDto } from "../src/stores/document-reads/policy";
import { documentReadStorePostgres } from "../src/stores/document-reads/postgres";
import { documentReadStoreSqlite } from "../src/stores/document-reads/sqlite";
import { requireDocument } from "../src/stores/document-reads/policy";
import {
  type DocumentEditInput,
  type NewDocumentInput,
} from "../src/stores/issue-document-writes/contract";
import { documentWritesSqlite } from "../src/stores/issue-document-writes/sqlite";
import { changeDocumentWith, createDocumentWith } from "../src/stores/issue-document-writes/policy";
import { documentWritesPostgres } from "../src/stores/issue-document-writes/postgres";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];
type Doc = ReturnType<typeof docDto>;
type Counts = {
  readonly documents: number;
  readonly revisions: number;
  readonly documentEvents: number;
  readonly issueChanged: number;
  readonly proposed: number;
  readonly superseded: number;
  readonly counter: number;
  readonly ready: boolean;
};
type Backend = {
  readonly member: (userId: string) => Effect.Effect<Member, unknown>;
  readonly create: (
    member: Member,
    reference: string,
    input: NewDocumentInput,
  ) => Effect.Effect<Doc, unknown>;
  readonly change: (
    member: Member,
    reference: string,
    change: DocumentEditInput | boolean,
  ) => Effect.Effect<Doc, unknown>;
  /** Writes the document, then fails, so the transaction must roll back everything it wrote. */
  readonly failCreate: (
    member: Member,
    reference: string,
    input: NewDocumentInput,
  ) => Effect.Effect<never, unknown>;
  readonly failChange: (
    member: Member,
    reference: string,
    change: DocumentEditInput,
  ) => Effect.Effect<never, unknown>;
  readonly document: (reference: string) => Effect.Effect<Doc, unknown>;
  readonly counts: () => Effect.Effect<Counts, unknown>;
  readonly activityKinds: () => Effect.Effect<string[], unknown>;
  readonly setReady: (issueId: string, ready: boolean) => Effect.Effect<void, unknown>;
  /** Makes the organisation scoped, so people see only the projects they hold a grant on. */
  readonly scope: () => Effect.Effect<void, unknown>;
};
type Harness = (use: (backend: Backend) => Effect.Effect<void, unknown>) => Promise<void>;

const id = (n: number) =>
  `00000000-0000-4000-8000-${(0xe00000 + n).toString(16).padStart(12, "0")}`;
const forced = "Forced after the document writes.";

const ids = {
  org: id(1),
  foreignOrg: id(2),
  owner: id(10),
  ada: id(11),
  captain: id(20),
  fleet: id(30),
  nav: id(40),
  navState: id(41),
  foreignProject: id(42),
  foreignState: id(43),
  issueOne: id(50),
  issueTwo: id(51),
  runbook: id(60),
  retired: id(61),
  uploadOne: id(70),
  uploadTwo: id(71),
};

const hash = "a".repeat(64);
const agentRows = {
  id: ids.captain,
  organisationId: ids.org,
  subject: "pioneer@example.com",
  ...agentNameValues({ name: "Pioneer" }),
  agentRank: "captain" as const,
  agentFleet: "alpha",
  agentFleetId: ids.fleet,
  agentModel: "example-model",
  agentIrcNick: "Pioneer",
  username: "Pioneer",
  registeredById: ids.owner,
};

const organisationRows = [
  { id: ids.org, provider: "dev" as const, externalId: "issue-document-writes" },
  { id: ids.foreignOrg, provider: "dev" as const, externalId: "issue-document-writes-foreign" },
];
const fleetRows = [{ id: ids.fleet, organisationId: ids.org, slug: "alpha", name: "Alpha" }];
const userRows = [
  {
    id: ids.owner,
    organisationId: ids.org,
    subject: "owner@example.com",
    displayName: "Owner",
    role: "admin" as const,
  },
  { id: ids.ada, organisationId: ids.org, subject: "ada@example.com", displayName: "Ada" },
  agentRows,
];
const projectRow = {
  id: ids.nav,
  organisationId: ids.org,
  key: "NAV",
  name: "Navigation",
  leadId: ids.owner,
  createdByUserId: ids.owner,
  defaultStateId: ids.navState,
  requiredHumanApprovalTypes: ["spec", "design"],
};
const stateRow = {
  id: ids.navState,
  organisationId: ids.org,
  projectId: ids.nav,
  name: "Todo",
  type: "unstarted" as const,
  position: 1,
  isDefault: true,
};
const issueRows = [
  {
    id: ids.issueOne,
    organisationId: ids.org,
    projectId: ids.nav,
    number: 1,
    identifier: "NAV-1",
    title: "Login flow",
    summary: "Sign in",
    stateId: ids.navState,
    createdById: ids.owner,
  },
  {
    id: ids.issueTwo,
    organisationId: ids.org,
    projectId: ids.nav,
    number: 2,
    identifier: "NAV-2",
    title: "Kiosk",
    summary: "Kiosk mode",
    stateId: ids.navState,
    createdById: ids.owner,
  },
];
const typeRows = [
  { id: ids.runbook, organisationId: ids.org, name: "Runbook", isActive: true, version: 1 },
  { id: ids.retired, organisationId: ids.org, name: "Retired", isActive: false, version: 1 },
];
const uploadRows = [
  { id: ids.uploadOne, issueId: ids.issueOne },
  { id: ids.uploadTwo, issueId: ids.issueTwo },
].map(({ id, issueId }) => ({
  id,
  organisationId: ids.org,
  issueId,
  uploadedById: ids.owner,
  kind: "image" as const,
  state: "ready" as const,
  fileName: `${id}.png`,
  contentType: "image/png",
  sizeBytes: 12,
  sha256: hash,
}));

function seedSqlite(db: SqliteDatabase) {
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values(organisationRows);
    yield* db.insert(sqlite.fleets).values(fleetRows);
    yield* db.insert(sqlite.users).values(userRows);
    yield* db.insert(sqlite.projects).values([projectRow]);
    yield* db.insert(sqlite.states).values([{ ...stateRow, ...workflowStateNameValues(stateRow) }]);
    yield* db
      .insert(sqlite.issues)
      .values(issueRows.map((row) => ({ ...row, ...issueTextValues(row) })));
    yield* db
      .insert(sqlite.projectDocumentTypes)
      .values(typeRows.map((row) => ({ ...row, nameKey: sqliteComparisonKey(row.name) })));
    yield* db.insert(sqlite.uploads).values(uploadRows);
  });
}

function seedPostgres(db: PgDb) {
  return Effect.gen(function* () {
    yield* db.insert(postgres.organisations).values(organisationRows);
    yield* db.insert(postgres.fleets).values(fleetRows);
    yield* db.insert(postgres.users).values(userRows);
    yield* db.insert(postgres.projects).values([projectRow]);
    yield* db.insert(postgres.states).values([stateRow]);
    yield* db.insert(postgres.issues).values(issueRows);
    yield* db.insert(postgres.projectDocumentTypes).values(typeRows);
    yield* db.insert(postgres.uploads).values(uploadRows);
  });
}

function sqliteBackend(db: SqliteDatabase): Backend {
  const activity = sqliteIssueActivity(db, () => Effect.void);
  const selected = { backend: "sqlite" as const, ...activity };
  const onSelected = <A, E>(effect: Effect.Effect<A, E, SelectedDatabase>) =>
    effect.pipe(Effect.provideService(SelectedDatabase, selected));
  const forcedError = () => new Error(forced);
  const load = (userId: string) =>
    db
      .select()
      .from(sqlite.users)
      .where(eq(sqlite.users.id, userId))
      .pipe(Effect.map(([row]) => ({ ...row!, source: "rest" as const, relayedCrew: null })));
  const counted = (query: Effect.Effect<readonly { n: number }[], unknown>) =>
    query.pipe(Effect.map(([row]) => row?.n ?? 0));
  const documentRead = (reference: string) =>
    load(ids.owner).pipe(
      Effect.flatMap((owner) => requireDocument(documentReadStoreSqlite(db, owner), reference)),
      Effect.map(docDto),
    );
  return {
    member: load,
    create: (member, reference, input) => onSelected(createDocument(member, reference, input)),
    change: (member, reference, change) => onSelected(changeDocument(member, reference, change)),
    failCreate: (member, reference, input) =>
      activity.withIssueActivity((tx, append) =>
        createDocumentWith(
          documentWritesSqlite(tx, member, append, activity.publishAfterCommit),
          member,
          reference,
          input,
        ).pipe(Effect.andThen(Effect.fail(forcedError()))),
      ),
    failChange: (member, reference, change) =>
      activity.withIssueActivity((tx, append) =>
        changeDocumentWith(
          documentWritesSqlite(tx, member, append, activity.publishAfterCommit),
          member,
          reference,
          change,
        ).pipe(Effect.andThen(Effect.fail(forcedError()))),
      ),
    document: documentRead,
    counts: () =>
      Effect.all({
        documents: counted(db.select({ n: sql<number>`count(*)` }).from(sqlite.issueDocuments)),
        revisions: counted(db.select({ n: sql<number>`count(*)` }).from(sqlite.issueDocumentRevisions)),
        documentEvents: counted(
          db
            .select({ n: sql<number>`count(*)` })
            .from(sqlite.issueActivity)
            .where(sql`${sqlite.issueActivity.kind} like 'document.%'`),
        ),
        issueChanged: counted(
          db
            .select({ n: sql<number>`count(*)` })
            .from(sqlite.issueActivity)
            .where(eq(sqlite.issueActivity.kind, "issue.changed")),
        ),
        proposed: counted(
          db
            .select({ n: sql<number>`count(*)` })
            .from(sqlite.decisions)
            .where(eq(sqlite.decisions.status, "proposed")),
        ),
        superseded: counted(
          db
            .select({ n: sql<number>`count(*)` })
            .from(sqlite.decisions)
            .where(eq(sqlite.decisions.status, "superseded")),
        ),
        counter: counted(
          db
            .select({ n: sqlite.documentCounters.number })
            .from(sqlite.documentCounters)
            .where(eq(sqlite.documentCounters.projectId, ids.nav)),
        ),
        ready: db
          .select({ ready: sqlite.issues.readyForAgents })
          .from(sqlite.issues)
          .where(eq(sqlite.issues.id, ids.issueOne))
          .pipe(Effect.map(([row]) => Boolean(row?.ready))),
      }),
    activityKinds: () =>
      db
        .select({ kind: sqlite.issueActivity.kind })
        .from(sqlite.issueActivity)
        .orderBy(sqlite.issueActivity.id)
        .pipe(Effect.map((rows) => rows.map((row) => row.kind))),
    setReady: (issueId, ready) =>
      db
        .update(sqlite.issues)
        .set({ readyForAgents: ready })
        .where(eq(sqlite.issues.id, issueId))
        .pipe(Effect.asVoid),
    scope: () =>
      db
        .update(sqlite.organisations)
        .set({ initiativeAccessMode: "scoped" })
        .where(eq(sqlite.organisations.id, ids.org))
        .pipe(Effect.asVoid),
  };
}

function postgresBackend(db: PgDb): Backend {
  const load = (userId: string) =>
    db
      .select()
      .from(postgres.users)
      .where(eq(postgres.users.id, userId))
      .pipe(Effect.map(([row]) => ({ ...row!, source: "rest" as const, relayedCrew: null })));
  const forcedError = () => new Error(forced);
  const counted = (query: Effect.Effect<readonly { n: number }[], unknown>) =>
    query.pipe(Effect.map(([row]) => row?.n ?? 0));
  const documentRead = (reference: string) =>
    load(ids.owner).pipe(
      Effect.flatMap((owner) => requireDocument(documentReadStorePostgres(db, owner), reference)),
      Effect.map(docDto),
    );
  return {
    member: load,
    create: (member, reference, input) =>
      createDocument(member, reference, input).pipe(
        Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
      ),
    change: (member, reference, change) =>
      changeDocument(member, reference, change).pipe(
        Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
      ),
    failCreate: (member, reference, input) =>
      db.transaction((tx) =>
        lockInitiativeWrites(tx, member.organisationId).pipe(
          Effect.andThen(
            createDocumentWith(documentWritesPostgres(tx, member), member, reference, input),
          ),
          Effect.andThen(Effect.fail(forcedError())),
        ),
      ),
    failChange: (member, reference, change) =>
      db.transaction((tx) =>
        lockInitiativeWrites(tx, member.organisationId).pipe(
          Effect.andThen(
            changeDocumentWith(documentWritesPostgres(tx, member), member, reference, change),
          ),
          Effect.andThen(Effect.fail(forcedError())),
        ),
      ),
    document: documentRead,
    counts: () =>
      Effect.all({
        documents: counted(
          db.select({ n: sql<number>`count(*)::int` }).from(postgres.issueDocuments),
        ),
        revisions: counted(
          db.select({ n: sql<number>`count(*)::int` }).from(postgres.issueDocumentRevisions),
        ),
        documentEvents: counted(
          db
            .select({ n: sql<number>`count(*)::int` })
            .from(postgres.issueActivity)
            .where(sql`${postgres.issueActivity.kind} like 'document.%'`),
        ),
        issueChanged: counted(
          db
            .select({ n: sql<number>`count(*)::int` })
            .from(postgres.issueActivity)
            .where(eq(postgres.issueActivity.kind, "issue.changed")),
        ),
        proposed: counted(
          db
            .select({ n: sql<number>`count(*)::int` })
            .from(postgres.decisions)
            .where(eq(postgres.decisions.status, "proposed")),
        ),
        superseded: counted(
          db
            .select({ n: sql<number>`count(*)::int` })
            .from(postgres.decisions)
            .where(eq(postgres.decisions.status, "superseded")),
        ),
        counter: counted(
          db
            .select({ n: postgres.documentCounters.number })
            .from(postgres.documentCounters)
            .where(eq(postgres.documentCounters.projectId, ids.nav)),
        ),
        ready: db
          .select({ ready: postgres.issues.readyForAgents })
          .from(postgres.issues)
          .where(eq(postgres.issues.id, ids.issueOne))
          .pipe(Effect.map(([row]) => Boolean(row?.ready))),
      }),
    activityKinds: () =>
      db
        .select({ kind: postgres.issueActivity.kind })
        .from(postgres.issueActivity)
        .orderBy(postgres.issueActivity.id)
        .pipe(Effect.map((rows) => rows.map((row) => row.kind))),
    setReady: (issueId, ready) =>
      db
        .update(postgres.issues)
        .set({ readyForAgents: ready })
        .where(eq(postgres.issues.id, issueId))
        .pipe(Effect.asVoid),
    scope: () =>
      db
        .update(postgres.organisations)
        .set({ initiativeAccessMode: "scoped" })
        .where(eq(postgres.organisations.id, ids.org))
        .pipe(Effect.asVoid),
  };
}

const sqliteHarness: Harness = (use) =>
  withSqlite((db) => seedSqlite(db).pipe(Effect.andThen(use(sqliteBackend(db)))));

async function withPostgres<A, E>(use: (db: PgDb) => Effect.Effect<A, E, Scope.Scope>): Promise<A> {
  const fixture = await isolatedDatabase("issue_document_writes_store");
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

const postgresHarness: Harness = (use) =>
  withPostgres((db) => seedPostgres(db).pipe(Effect.andThen(use(postgresBackend(db)))));

const spec = (patch: Partial<NewDocumentInput> = {}): NewDocumentInput => ({
  type: "spec",
  title: "Login spec",
  content: "Sign in with the kiosk route.",
  ...patch,
});

function cases(harness: Harness) {
  test("creates a document with its number, first revision, author and activity", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const first = yield* b.create(owner, "NAV-1", {
          type: "general",
          title: "Notes",
          content: "Hello",
        });
        expect(first).toMatchObject({
          reference: "NAV-DOC-1",
          revision: 1,
          title: "Notes",
          content: "Hello",
          authorUserId: ids.owner,
          archived: false,
        });
        const second = yield* b.create(owner, "NAV-1", {
          type: "general",
          title: "More",
          content: "Again",
        });
        expect(second.reference).toBe("NAV-DOC-2");
        expect(yield* b.counts()).toMatchObject({
          documents: 2,
          revisions: 2,
          counter: 2,
          documentEvents: 2,
        });
        expect(yield* b.activityKinds()).toEqual(["document.created", "document.created"]);
      }),
    ));

  test("a scoped organisation refuses a person without a grant on the project, writing nothing", () =>
    harness((b) =>
      Effect.gen(function* () {
        yield* b.scope();
        const ada = yield* b.member(ids.ada);
        const before = yield* b.counts();
        expect(yield* Effect.flip(b.create(ada, "NAV-1", spec()))).toMatchObject({
          status: 404,
          detail: "Issue not found.",
        });
        expect(yield* b.counts()).toEqual(before);
      }),
    ));

  test("re-reads a stale administrator claim inside the write, refusing a stored member", () =>
    harness((b) =>
      Effect.gen(function* () {
        yield* b.scope();
        const ada = yield* b.member(ids.ada);
        const claimed = { ...ada, role: "admin" as const };
        const before = yield* b.counts();
        expect(yield* Effect.flip(b.create(claimed, "NAV-1", spec()))).toMatchObject({
          status: 404,
          detail: "Project not found.",
        });
        expect(yield* b.counts()).toEqual(before);
      }),
    ));

  test("refuses custom types outside the general kind and retired types", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        expect(
          yield* Effect.flip(
            b.create(owner, "NAV-1", {
              type: "spec",
              title: "Runbook",
              content: "Steps",
              documentTypeId: ids.runbook,
            }),
          ),
        ).toMatchObject({
          status: 400,
          detail: "Use the general review kind with a custom document type.",
        });
        expect(
          yield* Effect.flip(
            b.create(owner, "NAV-1", {
              type: "general",
              title: "Retired",
              content: "Steps",
              documentTypeId: ids.retired,
            }),
          ),
        ).toMatchObject({ status: 404, detail: "Active document type not found." });
        const custom = yield* b.create(owner, "NAV-1", {
          type: "general",
          title: "Runbook",
          content: "Steps",
          documentTypeId: ids.runbook,
        });
        expect(custom).toMatchObject({ type: "general", documentTypeId: ids.runbook });
        expect((yield* b.counts()).documents).toBe(1);
      }),
    ));

  test("refuses stale edits and writes nothing for a no-op edit", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        yield* b.create(owner, "NAV-1", { type: "general", title: "Notes", content: "Hello" });
        expect(
          yield* Effect.flip(b.change(owner, "NAV-DOC-1", { baseRevision: 0, title: "Stale" })),
        ).toMatchObject({
          status: 409,
          detail: "The document revision is stale.",
          currentRevision: 1,
          currentVersion: 1,
        });
        const same = yield* b.change(owner, "NAV-DOC-1", {
          baseRevision: 1,
          title: "Notes",
          content: "Hello",
        });
        expect(same).toMatchObject({ revision: 1, title: "Notes" });
        expect((yield* b.counts()).revisions).toBe(1);
        expect((yield* b.counts()).documentEvents).toBe(1);

        const edited = yield* b.change(owner, "NAV-DOC-1", { baseRevision: 1, title: "Renamed" });
        expect(edited).toMatchObject({ revision: 2, title: "Renamed", content: "Hello" });
        expect(
          yield* Effect.flip(b.change(owner, "NAV-DOC-1", { baseRevision: 1, title: "Again" })),
        ).toMatchObject({ status: 409 });
        expect(yield* b.counts()).toMatchObject({ revisions: 2, documentEvents: 2 });
        expect((yield* b.document("NAV-DOC-1")).revision).toBe(2);
        yield* b.change(owner, "NAV-DOC-1", true);
        const refusal = yield* Effect.flip(
          b.change(owner, "NAV-DOC-1", { baseRevision: 0, title: "Archived" }),
        );
        expect(refusal).toMatchObject({
          status: 409,
          detail: "Unarchive the document before editing.",
        });
        expect(refusal).not.toHaveProperty("currentRevision");
        expect(refusal).not.toHaveProperty("currentVersion");
      }),
    ));

  test("queues an agent's required approval and supersedes it on the next revision", () =>
    harness((b) =>
      Effect.gen(function* () {
        const captain = yield* b.member(ids.captain);
        yield* b.create(captain, "NAV-1", spec());
        expect(yield* b.counts()).toMatchObject({ proposed: 1, superseded: 0 });

        const revised = yield* b.change(captain, "NAV-DOC-1", {
          baseRevision: 1,
          title: "Login spec v2",
        });
        expect(revised).toMatchObject({ revision: 2, title: "Login spec v2" });
        expect(yield* b.counts()).toMatchObject({ proposed: 1, superseded: 1 });
      }),
    ));

  test("a person's revision supersedes pending approvals and clears readiness", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const captain = yield* b.member(ids.captain);
        yield* b.create(captain, "NAV-1", spec());
        yield* b.setReady(ids.issueOne, true);
        const edited = yield* b.change(owner, "NAV-DOC-1", { baseRevision: 1, title: "Human v2" });
        expect(edited).toMatchObject({ revision: 2 });
        expect(yield* b.counts()).toMatchObject({ proposed: 0, superseded: 1, ready: false });
        expect(yield* b.activityKinds()).toContain("issue.changed");
      }),
    ));

  test("refuses an agent's archive of a required document and lets a person restore it", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const captain = yield* b.member(ids.captain);
        yield* b.create(owner, "NAV-1", spec());
        expect(yield* Effect.flip(b.change(captain, "NAV-DOC-1", true))).toMatchObject({
          status: 403,
        });
        const archived = yield* b.change(owner, "NAV-DOC-1", true);
        expect(archived).toMatchObject({ archived: true });
        expect(yield* b.change(owner, "NAV-DOC-1", true)).toMatchObject({ archived: true });
        expect((yield* b.counts()).documentEvents).toBe(2);

        yield* b.setReady(ids.issueOne, true);
        const restored = yield* b.change(owner, "NAV-DOC-1", false);
        expect(restored).toMatchObject({ archived: false, archivedAt: null });
        expect(yield* b.counts()).toMatchObject({ ready: false });
        expect((yield* b.counts()).documentEvents).toBe(3);
      }),
    ));

  test("allows only ready uploads on this issue as media", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const own = yield* b.create(owner, "NAV-1", {
          type: "general",
          title: "Shot",
          content: `![shot](/api/v1/issues/media/${ids.uploadOne})`,
        });
        expect(own.content).toContain(ids.uploadOne);
        expect(
          yield* Effect.flip(
            b.create(owner, "NAV-1", {
              type: "general",
              title: "Foreign",
              content: `![shot](/api/v1/issues/media/${ids.uploadTwo})`,
            }),
          ),
        ).toMatchObject({ status: 400 });
        expect(
          yield* Effect.flip(
            b.change(owner, "NAV-DOC-1", {
              baseRevision: 1,
              content: `![shot](/api/v1/issues/media/${ids.uploadTwo})`,
            }),
          ),
        ).toMatchObject({ status: 400 });
        expect((yield* b.counts()).revisions).toBe(1);
      }),
    ));

  test("restoring an explicitly required Design clears readiness", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const document = yield* b.create(owner, "NAV-1", spec({ type: "design" }));
        yield* b.change(owner, document.reference, true);
        yield* b.setReady(ids.issueOne, true);
        const restored = yield* b.change(owner, document.reference, false);
        expect(restored.archived).toBe(false);
        expect(yield* b.counts()).toMatchObject({ ready: false });
        expect(yield* b.activityKinds()).toContain("issue.changed");
      }),
    ));

  test("rolls back the document, counter, activity and proposal when a later step fails", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const captain = yield* b.member(ids.captain);
        yield* b.create(owner, "NAV-1", { type: "general", title: "Notes", content: "Hello" });
        const before = yield* b.counts();

        expect(yield* Effect.flip(b.failCreate(captain, "NAV-1", spec()))).toMatchObject({
          message: forced,
        });
        expect(yield* b.counts()).toEqual(before);

        expect(
          yield* Effect.flip(
            b.failChange(owner, "NAV-DOC-1", { baseRevision: 1, title: "Rolled back" }),
          ),
        ).toMatchObject({ message: forced });
        expect(yield* b.counts()).toEqual(before);
        expect((yield* b.document("NAV-DOC-1")).title).toBe("Notes");
      }),
    ));
}

describe("SQLite issue document writes", () => {
  cases(sqliteHarness);
});

describe.skipIf(!testDatabase)("PostgreSQL issue document writes", () => {
  cases(postgresHarness);
});
