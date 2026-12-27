import { insertIssueDocumentsPostgres, insertIssueDocumentsSqlite } from "./issue-document-fixture";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import type { SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import * as postgres from "../src/schema";
import type { DocumentReadStore } from "../src/stores/document-reads/contract";
import { documentReadStorePostgres } from "../src/stores/document-reads/postgres";
import {
  docDto,
  listDocumentsWith,
  listProjectIssueDocumentsWith,
  listRevisionsWith,
  requireDocument,
  requireRevision,
} from "../src/stores/document-reads/policy";
import { documentReadStoreSqlite } from "../src/stores/document-reads/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];
type Revise = (documentId: string, number: number, title: string) => Effect.Effect<void, unknown>;
type Engine = {
  readonly seed: () => Effect.Effect<void, unknown>;
  readonly reads: (organisationId: string) => DocumentReadStore;
  readonly transaction: <A>(
    organisationId: string,
    work: (reads: DocumentReadStore, revise: Revise) => Effect.Effect<A, unknown>,
  ) => Effect.Effect<A, unknown>;
  /** Makes the home organisation scoped, so people see only the projects they hold a grant on. */
  readonly scope: () => Effect.Effect<void, unknown>;
  /** The reads a person makes, loaded from their stored row. */
  readonly readsAs: (userId: string) => Effect.Effect<DocumentReadStore, unknown>;
};
type Harness = (use: (engine: Engine) => Effect.Effect<void, unknown>) => Promise<void>;

const id = (n: number) => `00000000-0000-4000-8000-${(0xd0000 + n).toString(16).padStart(12, "0")}`;
const at = (second: number) => new Date(Date.UTC(2026, 11, 2, 9, 0, second));
const largeBody = "Document body.\n".repeat(32_768);

const ids = {
  home: id(1),
  owner: id(2),
  editor: id(3),
  captain: id(4),
  project: id(10),
  state: id(11),
  issue: id(20),
  otherIssue: id(21),
  specDoc: id(30),
  generalDoc: id(31),
  designDoc: id(32),
  otherDoc: id(33),
  foreign: id(40),
  foreignOwner: id(41),
  foreignProject: id(42),
  foreignState: id(43),
  foreignIssue: id(44),
  foreignDoc: id(45),
};

function seedSqlite(db: SqliteDatabase) {
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values([
      { id: ids.home, provider: "dev", externalId: "document-reads-home" },
      { id: ids.foreign, provider: "dev", externalId: "document-reads-foreign" },
    ]);
    yield* db.insert(sqlite.users).values([
      {
        id: ids.owner,
        organisationId: ids.home,
        subject: "owner",
        displayName: "Owner",
        role: "admin",
      },
      { id: ids.editor, organisationId: ids.home, subject: "editor", displayName: "Editor" },
      {
        id: ids.captain,
        organisationId: ids.home,
        subject: "captain",
        ...agentNameValues({ name: "Pioneer" }),
        agentRank: "captain",
        agentFleet: "alpha",
        agentModel: "example-model",
        agentIrcNick: "Pioneer",
        username: "Pioneer",
        registeredById: ids.owner,
      },
      {
        id: ids.foreignOwner,
        organisationId: ids.foreign,
        subject: "foreign-owner",
        displayName: "Foreign owner",
        role: "admin",
      },
    ]);
    yield* db.insert(sqlite.projects).values([
      {
        id: ids.project,
        organisationId: ids.home,
        key: "NAV",
        name: "Navigation",
        leadId: ids.owner,
        createdByUserId: ids.owner,
        defaultStateId: ids.state,
      },
      {
        id: ids.foreignProject,
        organisationId: ids.foreign,
        key: "NAV",
        name: "Navigation",
        leadId: ids.foreignOwner,
        createdByUserId: ids.foreignOwner,
        defaultStateId: ids.foreignState,
      },
    ]);
    yield* db.insert(sqlite.states).values([
      {
        id: ids.state,
        organisationId: ids.home,
        projectId: ids.project,
        ...workflowStateNameValues({ name: "Todo" }),
        type: "unstarted",
        position: 1,
        isDefault: true,
      },
      {
        id: ids.foreignState,
        organisationId: ids.foreign,
        projectId: ids.foreignProject,
        ...workflowStateNameValues({ name: "Todo" }),
        type: "unstarted",
        position: 1,
        isDefault: true,
      },
    ]);
    yield* db.insert(sqlite.issues).values([
      {
        id: ids.issue,
        organisationId: ids.home,
        projectId: ids.project,
        number: 7,
        identifier: "NAV-7",
        ...issueTextValues({ title: "Login", summary: "Login flow" }),
        stateId: ids.state,
        createdById: ids.owner,
      },
      {
        id: ids.otherIssue,
        organisationId: ids.home,
        projectId: ids.project,
        number: 8,
        identifier: "NAV-8",
        ...issueTextValues({ title: "Backend", summary: "Other work" }),
        stateId: ids.state,
        createdById: ids.owner,
      },
      {
        id: ids.foreignIssue,
        organisationId: ids.foreign,
        projectId: ids.foreignProject,
        number: 7,
        identifier: "NAV-7",
        ...issueTextValues({ title: "Foreign", summary: "Foreign login" }),
        stateId: ids.foreignState,
        createdById: ids.foreignOwner,
      },
    ]);
    yield* db.insert(sqlite.issueAliases).values([
      { organisationId: ids.home, identifier: "NAV-3", issueId: ids.issue },
      { organisationId: ids.foreign, identifier: "NAV-3", issueId: ids.foreignIssue },
    ]);
    yield* insertIssueDocumentsSqlite(db, [
      {
        id: ids.specDoc,
        organisationId: ids.home,
        issueId: ids.issue,
        originalProjectId: ids.project,
        reference: "NAV-DOC-1",
        type: "spec",
        authorId: ids.owner,
        currentRevision: 3,
        createdAt: at(1),
        updatedAt: at(3),
      },
      {
        id: ids.generalDoc,
        organisationId: ids.home,
        issueId: ids.issue,
        originalProjectId: ids.project,
        reference: "NAV-DOC-2",
        type: "general",
        authorId: ids.editor,
        currentRevision: 1,
        archivedAt: at(5),
        createdAt: at(2),
        updatedAt: at(5),
      },
      {
        id: ids.designDoc,
        organisationId: ids.home,
        issueId: ids.issue,
        originalProjectId: ids.project,
        reference: "NAV-DOC-4",
        type: "design",
        authorId: ids.owner,
        currentRevision: 1,
        createdAt: at(4),
        updatedAt: at(4),
      },
      {
        id: ids.otherDoc,
        organisationId: ids.home,
        issueId: ids.otherIssue,
        originalProjectId: ids.project,
        reference: "NAV-DOC-3",
        type: "spec",
        authorId: ids.owner,
        currentRevision: 1,
        createdAt: at(6),
        updatedAt: at(6),
      },
      {
        id: ids.foreignDoc,
        organisationId: ids.foreign,
        issueId: ids.foreignIssue,
        originalProjectId: ids.foreignProject,
        reference: "NAV-DOC-1",
        type: "spec",
        authorId: ids.foreignOwner,
        currentRevision: 1,
        createdAt: at(1),
        updatedAt: at(1),
      },
    ]);
    yield* db.insert(sqlite.documentRevisions).values([
      {
        organisationId: ids.home,
        documentId: ids.specDoc,
        number: 1,
        title: "Spec v1",
        content: "Spec body one",
        note: null,
        authorId: ids.owner,
        createdAt: at(1),
      },
      {
        organisationId: ids.home,
        documentId: ids.specDoc,
        number: 2,
        title: "Spec v2",
        content: "Spec body two",
        note: "Agent revision",
        authorId: ids.captain,
        createdAt: at(2),
      },
      {
        organisationId: ids.home,
        documentId: ids.specDoc,
        number: 3,
        title: "Spec v3",
        content: largeBody,
        note: null,
        authorId: ids.editor,
        createdAt: at(3),
      },
      {
        organisationId: ids.home,
        documentId: ids.generalDoc,
        number: 1,
        title: "Runbook",
        content: "Runbook body",
        note: null,
        authorId: ids.editor,
        createdAt: at(2),
      },
      {
        organisationId: ids.home,
        documentId: ids.designDoc,
        number: 1,
        title: "Design",
        content: "Design body",
        note: null,
        authorId: ids.owner,
        createdAt: at(4),
      },
      {
        organisationId: ids.home,
        documentId: ids.otherDoc,
        number: 1,
        title: "Other",
        content: "Other body",
        note: null,
        authorId: ids.owner,
        createdAt: at(6),
      },
      {
        organisationId: ids.foreign,
        documentId: ids.foreignDoc,
        number: 1,
        title: "Foreign spec",
        content: "Foreign body",
        note: null,
        authorId: ids.foreignOwner,
        createdAt: at(1),
      },
    ]);
  });
}

function seedPostgres(db: PgDb) {
  return Effect.gen(function* () {
    yield* db.insert(postgres.organisations).values([
      { id: ids.home, provider: "dev", externalId: "document-reads-home" },
      { id: ids.foreign, provider: "dev", externalId: "document-reads-foreign" },
    ]);
    yield* db.insert(postgres.users).values([
      {
        id: ids.owner,
        organisationId: ids.home,
        subject: "owner",
        displayName: "Owner",
        role: "admin",
      },
      { id: ids.editor, organisationId: ids.home, subject: "editor", displayName: "Editor" },
      {
        id: ids.captain,
        organisationId: ids.home,
        subject: "captain",
        ...agentNameValues({ name: "Pioneer" }),
        agentRank: "captain",
        agentFleet: "alpha",
        agentModel: "example-model",
        agentIrcNick: "Pioneer",
        username: "Pioneer",
        registeredById: ids.owner,
      },
      {
        id: ids.foreignOwner,
        organisationId: ids.foreign,
        subject: "foreign-owner",
        displayName: "Foreign owner",
        role: "admin",
      },
    ]);
    yield* db.insert(postgres.projects).values([
      {
        id: ids.project,
        organisationId: ids.home,
        key: "NAV",
        name: "Navigation",
        leadId: ids.owner,
        createdByUserId: ids.owner,
        defaultStateId: ids.state,
      },
      {
        id: ids.foreignProject,
        organisationId: ids.foreign,
        key: "NAV",
        name: "Navigation",
        leadId: ids.foreignOwner,
        createdByUserId: ids.foreignOwner,
        defaultStateId: ids.foreignState,
      },
    ]);
    yield* db.insert(postgres.states).values([
      {
        id: ids.state,
        organisationId: ids.home,
        projectId: ids.project,
        name: "Todo",
        type: "unstarted",
        position: 1,
        isDefault: true,
      },
      {
        id: ids.foreignState,
        organisationId: ids.foreign,
        projectId: ids.foreignProject,
        name: "Todo",
        type: "unstarted",
        position: 1,
        isDefault: true,
      },
    ]);
    yield* db.insert(postgres.issues).values([
      {
        id: ids.issue,
        organisationId: ids.home,
        projectId: ids.project,
        number: 7,
        identifier: "NAV-7",
        title: "Login",
        summary: "Login flow",
        stateId: ids.state,
        createdById: ids.owner,
      },
      {
        id: ids.otherIssue,
        organisationId: ids.home,
        projectId: ids.project,
        number: 8,
        identifier: "NAV-8",
        title: "Backend",
        summary: "Other work",
        stateId: ids.state,
        createdById: ids.owner,
      },
      {
        id: ids.foreignIssue,
        organisationId: ids.foreign,
        projectId: ids.foreignProject,
        number: 7,
        identifier: "NAV-7",
        title: "Foreign",
        summary: "Foreign login",
        stateId: ids.foreignState,
        createdById: ids.foreignOwner,
      },
    ]);
    yield* db.insert(postgres.issueAliases).values([
      { organisationId: ids.home, identifier: "NAV-3", issueId: ids.issue },
      { organisationId: ids.foreign, identifier: "NAV-3", issueId: ids.foreignIssue },
    ]);
    yield* insertIssueDocumentsPostgres(db, [
      {
        id: ids.specDoc,
        organisationId: ids.home,
        issueId: ids.issue,
        originalProjectId: ids.project,
        reference: "NAV-DOC-1",
        type: "spec",
        authorId: ids.owner,
        currentRevision: 3,
        createdAt: at(1),
        updatedAt: at(3),
      },
      {
        id: ids.generalDoc,
        organisationId: ids.home,
        issueId: ids.issue,
        originalProjectId: ids.project,
        reference: "NAV-DOC-2",
        type: "general",
        authorId: ids.editor,
        currentRevision: 1,
        archivedAt: at(5),
        createdAt: at(2),
        updatedAt: at(5),
      },
      {
        id: ids.designDoc,
        organisationId: ids.home,
        issueId: ids.issue,
        originalProjectId: ids.project,
        reference: "NAV-DOC-4",
        type: "design",
        authorId: ids.owner,
        currentRevision: 1,
        createdAt: at(4),
        updatedAt: at(4),
      },
      {
        id: ids.otherDoc,
        organisationId: ids.home,
        issueId: ids.otherIssue,
        originalProjectId: ids.project,
        reference: "NAV-DOC-3",
        type: "spec",
        authorId: ids.owner,
        currentRevision: 1,
        createdAt: at(6),
        updatedAt: at(6),
      },
      {
        id: ids.foreignDoc,
        organisationId: ids.foreign,
        issueId: ids.foreignIssue,
        originalProjectId: ids.foreignProject,
        reference: "NAV-DOC-1",
        type: "spec",
        authorId: ids.foreignOwner,
        currentRevision: 1,
        createdAt: at(1),
        updatedAt: at(1),
      },
    ]);
    yield* db.insert(postgres.documentRevisions).values([
      {
        organisationId: ids.home,
        documentId: ids.specDoc,
        number: 1,
        title: "Spec v1",
        content: "Spec body one",
        note: null,
        authorId: ids.owner,
        createdAt: at(1),
      },
      {
        organisationId: ids.home,
        documentId: ids.specDoc,
        number: 2,
        title: "Spec v2",
        content: "Spec body two",
        note: "Agent revision",
        authorId: ids.captain,
        createdAt: at(2),
      },
      {
        organisationId: ids.home,
        documentId: ids.specDoc,
        number: 3,
        title: "Spec v3",
        content: largeBody,
        note: null,
        authorId: ids.editor,
        createdAt: at(3),
      },
      {
        organisationId: ids.home,
        documentId: ids.generalDoc,
        number: 1,
        title: "Runbook",
        content: "Runbook body",
        note: null,
        authorId: ids.editor,
        createdAt: at(2),
      },
      {
        organisationId: ids.home,
        documentId: ids.designDoc,
        number: 1,
        title: "Design",
        content: "Design body",
        note: null,
        authorId: ids.owner,
        createdAt: at(4),
      },
      {
        organisationId: ids.home,
        documentId: ids.otherDoc,
        number: 1,
        title: "Other",
        content: "Other body",
        note: null,
        authorId: ids.owner,
        createdAt: at(6),
      },
      {
        organisationId: ids.foreign,
        documentId: ids.foreignDoc,
        number: 1,
        title: "Foreign spec",
        content: "Foreign body",
        note: null,
        authorId: ids.foreignOwner,
        createdAt: at(1),
      },
    ]);
  });
}

const reviseSqlite =
  (tx: Pick<SqliteDatabase, "insert" | "update">): Revise =>
  (documentId, number, title) =>
    Effect.gen(function* () {
      yield* tx.insert(sqlite.documentRevisions).values({
        organisationId: ids.home,
        documentId,
        number,
        title,
        content: `${title} body`,
        note: null,
        authorId: ids.owner,
        createdAt: at(number + 10),
      });
      yield* tx
        .update(sqlite.documents)
        .set({ revisionNumber: number, version: number })
        .where(eq(sqlite.documents.id, documentId));
    });

const revisePostgres =
  (tx: Pick<PgDb, "insert" | "update">): Revise =>
  (documentId, number, title) =>
    Effect.gen(function* () {
      yield* tx.insert(postgres.documentRevisions).values({
        organisationId: ids.home,
        documentId,
        number,
        title,
        content: `${title} body`,
        note: null,
        authorId: ids.owner,
        createdAt: at(number + 10),
      });
      yield* tx
        .update(postgres.documents)
        .set({ revisionNumber: number, version: number })
        .where(eq(postgres.documents.id, documentId));
    });

/** An organisation administrator, whose initiative scope is the whole organisation. */
const administrator = (organisationId: string) =>
  ({ id: ids.owner, organisationId, role: "admin", agentRank: null }) as unknown as Member;

function sqliteEngine(db: SqliteDatabase): Engine {
  return {
    seed: () => seedSqlite(db),
    reads: (organisationId) => documentReadStoreSqlite(db, administrator(organisationId)),
    transaction: (organisationId, work) =>
      db.transaction((tx) =>
        work(documentReadStoreSqlite(tx, administrator(organisationId)), reviseSqlite(tx)),
      ),
    scope: () =>
      db
        .update(sqlite.organisations)
        .set({ initiativeAccessMode: "scoped" })
        .where(eq(sqlite.organisations.id, ids.home))
        .pipe(Effect.asVoid),
    readsAs: (userId) =>
      db
        .select()
        .from(sqlite.users)
        .where(eq(sqlite.users.id, userId))
        .pipe(
          Effect.map(([row]) =>
            documentReadStoreSqlite(db, { ...row!, source: "rest" as const, relayedCrew: null }),
          ),
        ),
  };
}

function postgresEngine(db: PgDb): Engine {
  return {
    seed: () => seedPostgres(db),
    reads: (organisationId) => documentReadStorePostgres(db, administrator(organisationId)),
    transaction: (organisationId, work) =>
      db.transaction((tx) =>
        work(documentReadStorePostgres(tx, administrator(organisationId)), revisePostgres(tx)),
      ),
    scope: () =>
      db
        .update(postgres.organisations)
        .set({ initiativeAccessMode: "scoped" })
        .where(eq(postgres.organisations.id, ids.home))
        .pipe(Effect.asVoid),
    readsAs: (userId) =>
      db
        .select()
        .from(postgres.users)
        .where(eq(postgres.users.id, userId))
        .pipe(
          Effect.map(([row]) =>
            documentReadStorePostgres(db, { ...row!, source: "rest" as const, relayedCrew: null }),
          ),
        ),
  };
}

const titles = (items: readonly { reference: string }[]) => items.map((item) => item.reference);

function cases(run: Harness) {
  test("references, UUIDs and issue aliases resolve only inside the organisation", () =>
    run((engine) =>
      Effect.gen(function* () {
        yield* engine.seed();
        const home = engine.reads(ids.home);
        const foreign = engine.reads(ids.foreign);
        for (const reference of [
          "nav-doc-1",
          "NAV-DOC-1",
          ids.specDoc,
          ids.specDoc.toUpperCase(),
        ]) {
          expect(docDto(yield* requireDocument(home, reference))).toMatchObject({
            id: ids.specDoc,
            reference: "NAV-DOC-1",
            revision: 3,
          });
        }
        expect(docDto(yield* requireDocument(foreign, "NAV-DOC-1"))).toMatchObject({
          id: ids.foreignDoc,
        });
        expect(yield* Effect.flip(requireDocument(foreign, ids.specDoc))).toMatchObject({
          status: 404,
          detail: "Document not found.",
        });
        expect(yield* Effect.flip(requireDocument(home, ids.foreignDoc))).toMatchObject({
          status: 404,
        });
        expect(yield* Effect.flip(requireDocument(home, "NAV-DOC-9"))).toMatchObject({
          status: 404,
        });
        expect(yield* Effect.flip(requireRevision(home, ids.specDoc, 9))).toMatchObject({
          status: 404,
          detail: "Document revision not found.",
        });
        expect(
          yield* Effect.flip(listRevisionsWith(home, ids.home, "NAV-DOC-9", {})),
        ).toMatchObject({ status: 404, detail: "Document not found." });

        for (const reference of [
          "NAV-7",
          "nav-7",
          "NAV-3",
          "nav-3",
          ids.issue,
          ids.issue.toUpperCase(),
        ]) {
          const list = yield* listDocumentsWith(home, ids.home, reference, {});
          expect(titles(list.items)).toEqual(["NAV-DOC-4", "NAV-DOC-1"]);
        }
        expect(titles((yield* listDocumentsWith(foreign, ids.foreign, "NAV-3", {})).items)).toEqual(
          ["NAV-DOC-1"],
        );
        expect(
          titles(
            (yield* listDocumentsWith(engine.reads(ids.home.toUpperCase()), ids.home, "nav-3", {}))
              .items,
          ),
        ).toEqual(["NAV-DOC-4", "NAV-DOC-1"]);
        expect(
          yield* Effect.flip(listDocumentsWith(foreign, ids.foreign, ids.issue, {})),
        ).toMatchObject({ status: 404, detail: "Issue not found." });
        expect(yield* Effect.flip(listDocumentsWith(home, ids.home, "NAV-99", {}))).toMatchObject({
          status: 404,
          detail: "Issue not found.",
        });
      }),
    ));

  test("the catalogue searches current readable revisions and binds cursors to filters", () =>
    run((engine) =>
      Effect.gen(function* () {
        yield* engine.seed();
        const reads = engine.reads(ids.home);
        const first = yield* listProjectIssueDocumentsWith(reads, ids.home, "NAV", { limit: 1 });
        expect(first.items).toHaveLength(1);
        expect(first.nextCursor).toBeTruthy();
        const second = yield* listProjectIssueDocumentsWith(reads, ids.home, "NAV", {
          limit: 1,
          cursor: first.nextCursor!,
        });
        expect(second.items).toHaveLength(1);
        expect(titles(first.items)).toEqual(["NAV-DOC-3"]);
        expect(titles(second.items)).toEqual(["NAV-DOC-4"]);
        const search = yield* listProjectIssueDocumentsWith(reads, ids.home, "NAV", {
          q: " sPeC v3 ",
        });
        expect(search.items).toHaveLength(1);
        expect(search.items[0]).toMatchObject({
          title: "Spec v3",
          revision: 3,
          issueReference: "NAV-7",
        });
        expect(search.items[0]?.content).toBeUndefined();
        expect(
          yield* Effect.flip(
            listProjectIssueDocumentsWith(reads, ids.home, "NAV", {
              q: "spec",
              cursor: first.nextCursor!,
            }),
          ),
        ).toMatchObject({ status: 400 });
        yield* engine.scope();
        const editor = yield* engine.readsAs(ids.editor);
        expect(
          yield* Effect.flip(listProjectIssueDocumentsWith(editor, ids.home, "NAV", {})),
        ).toMatchObject({ status: 404 });
      }),
    ));

  test("a scoped organisation shows a person without a project grant no document, issue or revision", () =>
    run((engine) =>
      Effect.gen(function* () {
        yield* engine.seed();
        yield* engine.scope();
        const editor = yield* engine.readsAs(ids.editor);
        const admin = engine.reads(ids.home);
        expect(docDto(yield* requireDocument(admin, ids.specDoc))).toMatchObject({
          id: ids.specDoc,
        });
        expect(yield* Effect.flip(requireDocument(editor, "NAV-DOC-1"))).toMatchObject({
          status: 404,
          detail: "Document not found.",
        });
        expect(yield* Effect.flip(requireDocument(editor, ids.specDoc))).toMatchObject({
          status: 404,
        });
        expect(yield* Effect.flip(requireRevision(editor, ids.specDoc, 1))).toMatchObject({
          status: 404,
        });
        expect(
          yield* Effect.flip(listRevisionsWith(editor, ids.home, "NAV-DOC-1", {})),
        ).toMatchObject({ status: 404, detail: "Document not found." });
        expect(yield* Effect.flip(listDocumentsWith(editor, ids.home, "NAV-3", {}))).toMatchObject({
          status: 404,
          detail: "Issue not found.",
        });
      }),
    ));

  test("archived documents are listed only on request and stay readable by reference", () =>
    run((engine) =>
      Effect.gen(function* () {
        yield* engine.seed();
        const reads = engine.reads(ids.home);
        const everything = yield* listDocumentsWith(reads, ids.home, "NAV-7", {
          includeArchived: true,
        });
        expect(titles(everything.items)).toEqual(["NAV-DOC-4", "NAV-DOC-2", "NAV-DOC-1"]);
        expect(everything.items.find((item) => item.reference === "NAV-DOC-2")).toMatchObject({
          archived: true,
          archivedAt: at(5).toISOString(),
        });
        const general = yield* listDocumentsWith(reads, ids.home, "NAV-7", {
          type: "general",
          includeArchived: true,
        });
        expect(titles(general.items)).toEqual(["NAV-DOC-2"]);
        expect(
          titles((yield* listDocumentsWith(reads, ids.home, "NAV-7", { type: "general" })).items),
        ).toEqual([]);
        expect(docDto(yield* requireDocument(reads, "NAV-DOC-2"))).toMatchObject({
          archived: true,
          archivedAt: at(5).toISOString(),
          revision: 1,
        });
      }),
    ));

  test("each revision reports the author who wrote it, and the document its creator", () =>
    run((engine) =>
      Effect.gen(function* () {
        yield* engine.seed();
        const reads = engine.reads(ids.home);
        const revisions = yield* listRevisionsWith(reads, ids.home, "NAV-DOC-1", {});
        expect(revisions.items.map((item) => [item.number, item.authorUserId])).toEqual([
          [3, ids.editor],
          [2, ids.captain],
          [1, ids.owner],
        ]);
        expect(revisions.items.find((item) => item.number === 2)?.author).toMatchObject({
          userId: ids.captain,
          kind: "agent",
          agent: { rank: "captain" },
        });
        expect(yield* requireRevision(reads, ids.specDoc, 2)).toMatchObject({
          authorUserId: ids.captain,
          note: "Agent revision",
          content: "Spec body two",
        });
        expect(docDto(yield* requireDocument(reads, "NAV-DOC-1"))).toMatchObject({
          authorUserId: ids.owner,
          revision: 3,
        });
      }),
    ));

  test("list responses omit content while single reads keep it", () =>
    run((engine) =>
      Effect.gen(function* () {
        yield* engine.seed();
        const reads = engine.reads(ids.home);
        const documents = yield* listDocumentsWith(reads, ids.home, "NAV-7", {
          includeArchived: true,
        });
        expect(documents.items.length).toBe(3);
        for (const item of documents.items) {
          expect(JSON.parse(JSON.stringify(item))).not.toHaveProperty("content");
        }
        const revisions = yield* listRevisionsWith(reads, ids.home, "NAV-DOC-1", {});
        for (const item of revisions.items) {
          expect(JSON.parse(JSON.stringify(item))).not.toHaveProperty("content");
        }
        expect(docDto(yield* requireDocument(reads, "NAV-DOC-1")).content).toBe(largeBody);
        expect((yield* requireRevision(reads, ids.specDoc, 3)).content).toBe(largeBody);
        expect((yield* requireRevision(reads, ids.specDoc, 2)).content).toBe("Spec body two");
      }),
    ));

  test("cursors walk one scope in order and are refused by any other scope", () =>
    run((engine) =>
      Effect.gen(function* () {
        yield* engine.seed();
        const reads = engine.reads(ids.home);
        const first = yield* listRevisionsWith(reads, ids.home, "NAV-DOC-1", { limit: 1 });
        expect(first.items.map((item) => item.number)).toEqual([3]);
        const second = yield* listRevisionsWith(reads, ids.home, "NAV-DOC-1", {
          limit: 1,
          cursor: first.nextCursor!,
        });
        expect(second.items.map((item) => item.number)).toEqual([2]);
        const third = yield* listRevisionsWith(reads, ids.home, "NAV-DOC-1", {
          limit: 1,
          cursor: second.nextCursor!,
        });
        expect(third.items.map((item) => item.number)).toEqual([1]);
        expect(third.nextCursor).toBeNull();
        expect(
          yield* Effect.flip(
            listRevisionsWith(reads, ids.home, "NAV-DOC-4", { cursor: first.nextCursor! }),
          ),
        ).toMatchObject({ status: 400, detail: "The cursor is invalid for these filters." });

        const archived = { includeArchived: true, limit: 1 };
        const pageOne = yield* listDocumentsWith(reads, ids.home, "NAV-7", archived);
        expect(titles(pageOne.items)).toEqual(["NAV-DOC-4"]);
        const pageTwo = yield* listDocumentsWith(reads, ids.home, "NAV-7", {
          ...archived,
          cursor: pageOne.nextCursor!,
        });
        expect(titles(pageTwo.items)).toEqual(["NAV-DOC-2"]);
        const pageThree = yield* listDocumentsWith(reads, ids.home, "NAV-7", {
          ...archived,
          cursor: pageTwo.nextCursor!,
        });
        expect(titles(pageThree.items)).toEqual(["NAV-DOC-1"]);
        expect(pageThree.nextCursor).toBeNull();

        const cursor = pageOne.nextCursor!;
        const refused = [
          listDocumentsWith(reads, ids.home, "NAV-7", { limit: 1, cursor }),
          listDocumentsWith(reads, ids.home, "NAV-7", { ...archived, type: "spec", cursor }),
          listDocumentsWith(reads, ids.home, "NAV-8", { ...archived, cursor }),
          listDocumentsWith(engine.reads(ids.foreign), ids.foreign, "NAV-3", {
            ...archived,
            cursor,
          }),
        ];
        for (const attempt of refused) {
          expect(yield* Effect.flip(attempt)).toMatchObject({
            status: 400,
            detail: "The cursor is invalid for these filters.",
          });
        }
      }),
    ));

  test("reads inside a caller's transaction see its writes, and a rollback removes them", () =>
    run((engine) =>
      Effect.gen(function* () {
        yield* engine.seed();
        const failure = yield* Effect.flip(
          engine.transaction(ids.home, (reads, revise) =>
            Effect.gen(function* () {
              yield* revise(ids.specDoc, 4, "Spec v4");
              expect(docDto(yield* requireDocument(reads, "NAV-DOC-1"))).toMatchObject({
                revision: 4,
                title: "Spec v4",
              });
              expect(yield* requireRevision(reads, ids.specDoc, 4)).toMatchObject({
                number: 4,
              });
              expect(
                (yield* listDocumentsWith(reads, ids.home, "NAV-7", {})).items.find(
                  (item) => item.id === ids.specDoc,
                ),
              ).toMatchObject({ revision: 4, title: "Spec v4" });
              expect(
                (yield* listRevisionsWith(reads, ids.home, "NAV-DOC-1", {})).items[0],
              ).toMatchObject({ number: 4, title: "Spec v4" });
              return yield* Effect.fail(new Error("roll back"));
            }),
          ),
        );
        expect(failure).toBeInstanceOf(Error);

        const reads = engine.reads(ids.home);
        expect(docDto(yield* requireDocument(reads, "NAV-DOC-1"))).toMatchObject({
          revision: 3,
          title: "Spec v3",
        });
        expect(yield* Effect.flip(requireRevision(reads, ids.specDoc, 4))).toMatchObject({
          status: 404,
        });

        yield* engine.transaction(ids.home, (_reads, revise) => revise(ids.specDoc, 4, "Spec v4"));
        expect(docDto(yield* requireDocument(reads, "NAV-DOC-1"))).toMatchObject({
          revision: 4,
          title: "Spec v4",
        });
      }),
    ));
}

describe("SQLite document reads", () => {
  cases((use) => withSqlite((db) => use(sqliteEngine(db))));
});

describe.skipIf(!testDatabase)("PostgreSQL document reads", () => {
  cases(async (use) => {
    const database = await isolatedDatabase("document_reads_store");
    try {
      await Effect.runPromise(
        Effect.flatMap(Database, (db) => use(postgresEngine(db))).pipe(
          Effect.provide(databaseLayer(database.url)),
        ),
      );
    } finally {
      await database.drop();
    }
  });
});
