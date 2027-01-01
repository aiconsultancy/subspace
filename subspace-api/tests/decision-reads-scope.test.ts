import { insertIssueDocumentsPostgres, insertIssueDocumentsSqlite } from "./issue-document-fixture";
import { describe, expect, test } from "bun:test";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/effect-postgres/migrator";
import { Effect, type Scope } from "effect";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { Database, databaseLayer } from "../src/db";
import type { SqliteDatabase } from "../src/db/sqlite";
import { decisionTextValues } from "../src/db/sqlite-decision-text";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import * as postgres from "../src/schema";
import {
  countDecisionsPostgres,
  getDecisionPostgres,
  getRevisionPostgres,
  listDecisionsPostgres,
  listRevisionsPostgres,
} from "../src/stores/decision-reads/postgres";
import {
  countDecisionsSqlite,
  getDecisionSqlite,
  getRevisionSqlite,
  listDecisionsSqlite,
  listRevisionsSqlite,
} from "../src/stores/decision-reads/sqlite";
import { decisionWritesPostgres } from "../src/stores/decision-writes/postgres";
import { createDecisionWith, type NewDecisionInput } from "../src/stores/decision-writes/creation";
import { createDecisionSqlite } from "../src/stores/decision-writes/sqlite";
import { localDatabase } from "./local-database";
import { withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];

const testDatabase = process.env.TEST_DATABASE_URL;
const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));

const id = (n: number) =>
  `00000000-0000-4000-8000-${(0xd00000 + n).toString(16).padStart(12, "0")}`;
const at = (milliseconds: number) => new Date(Date.UTC(2026, 11, 1, 9) + milliseconds);

const ids = {
  org: id(1),
  admin: id(10),
  viewer: id(11),
  contributor: id(12),
  waiting: id(13),
  branch: id(20),
  child: id(21),
  hidden: id(22),
  visibleProject: id(30),
  hiddenProject: id(31),
  visibleState: id(32),
  hiddenState: id(33),
  visibleIssue: id(40),
  hiddenIssue: id(41),
  hiddenDocument: id(42),
  visibleDecision: id(50),
  hiddenDecision: id(51),
  supersedingDecision: id(52),
  linkedDecision: id(53),
  linkedRevision: id(60),
  supersedingRevision: id(61),
};

const userRows = [
  {
    id: ids.admin,
    organisationId: ids.org,
    subject: "admin@example.com",
    displayName: "Admin",
    role: "admin" as const,
  },
  { id: ids.viewer, organisationId: ids.org, subject: "viewer@example.com", displayName: "Viewer" },
  {
    id: ids.contributor,
    organisationId: ids.org,
    subject: "contributor@example.com",
    displayName: "Contributor",
  },
  {
    id: ids.waiting,
    organisationId: ids.org,
    subject: "waiting@example.com",
    displayName: "Waiting",
  },
];

const initiativeRows = [
  { id: ids.branch, organisationId: ids.org, name: "Planning", ownerId: ids.admin },
  {
    id: ids.child,
    organisationId: ids.org,
    name: "Delivery",
    ownerId: ids.admin,
    parentId: ids.branch,
  },
  { id: ids.hidden, organisationId: ids.org, name: "Internal", ownerId: ids.admin },
];

const membershipRows = [
  { organisationId: ids.org, initiativeId: ids.child, userId: ids.viewer, role: "viewer" as const },
  {
    organisationId: ids.org,
    initiativeId: ids.branch,
    userId: ids.contributor,
    role: "contributor" as const,
  },
];

const projectRows = [
  {
    id: ids.visibleProject,
    organisationId: ids.org,
    key: "EXA",
    name: "Example",
    leadId: ids.admin,
    createdByUserId: ids.admin,
    defaultStateId: ids.visibleState,
    initiativeId: ids.child,
    nextDecisionNumber: 4,
  },
  {
    id: ids.hiddenProject,
    organisationId: ids.org,
    key: "HID",
    name: "Hidden",
    leadId: ids.admin,
    createdByUserId: ids.admin,
    defaultStateId: ids.hiddenState,
    initiativeId: ids.hidden,
  },
];

const stateRows = [
  {
    id: ids.visibleState,
    organisationId: ids.org,
    projectId: ids.visibleProject,
    name: "Todo",
    type: "unstarted" as const,
    position: 1,
    isDefault: true,
  },
  {
    id: ids.hiddenState,
    organisationId: ids.org,
    projectId: ids.hiddenProject,
    name: "Todo",
    type: "unstarted" as const,
    position: 1,
    isDefault: true,
  },
];

const issueRows = [
  {
    id: ids.visibleIssue,
    organisationId: ids.org,
    projectId: ids.visibleProject,
    number: 1,
    identifier: "EXA-1",
    title: "Visible work",
    summary: "Visible",
    stateId: ids.visibleState,
    createdById: ids.admin,
  },
  {
    id: ids.hiddenIssue,
    organisationId: ids.org,
    projectId: ids.hiddenProject,
    number: 1,
    identifier: "HID-1",
    title: "Hidden work",
    summary: "Hidden",
    stateId: ids.hiddenState,
    createdById: ids.admin,
  },
];

/** What a move keeps of the key that the visible issue had. */
const movedKey = { organisationId: ids.org, identifier: "EXA-1", issueId: ids.visibleIssue };

const decisionBase = {
  organisationId: ids.org,
  recordedById: ids.admin,
  decidedOn: "2026-12-01",
  madeByType: "human" as const,
  madeByUserId: ids.admin,
  evidenceKind: "subspaceComment" as const,
  evidenceReference: "comment-1",
};

const hiddenDocument = {
  id: ids.hiddenDocument,
  organisationId: ids.org,
  issueId: ids.hiddenIssue,
  originalProjectId: ids.hiddenProject,
  reference: "DOC-HID-1",
  type: "spec" as const,
  authorId: ids.admin,
};

const hiddenApproval = {
  options: [
    { id: "approve-document", label: "Approve" },
    { id: "request-changes", label: "Request changes" },
  ],
  recommendedOptionId: "approve-document",
  documentApproval: {
    issueId: ids.hiddenIssue,
    documentId: ids.hiddenDocument,
    documentRevision: 1,
    documentReference: hiddenDocument.reference,
  },
};

const decisionRows = [
  {
    ...decisionBase,
    id: ids.visibleDecision,
    identifier: "D-00001-EXA",
    projectId: ids.visibleProject,
    title: "Visible proposal",
    status: "proposed" as const,
    decision: "Ship the visible option.",
    createdAt: at(3000),
    updatedAt: at(3000),
  },
  {
    ...decisionBase,
    id: ids.hiddenDecision,
    identifier: "D-00001-HID",
    projectId: ids.hiddenProject,
    title: "Hidden proposal",
    status: "proposed" as const,
    decision: "Keep the hidden option.",
    createdAt: at(4000),
    updatedAt: at(4000),
  },
  {
    ...decisionBase,
    id: ids.supersedingDecision,
    identifier: "D-00002-EXA",
    projectId: ids.visibleProject,
    title: "Supersedes the hidden proposal",
    status: "accepted" as const,
    decision: "Replace the hidden option.",
    supersedesId: ids.hiddenDecision,
    acceptedAt: at(2000),
    acceptedByUserId: ids.admin,
    createdAt: at(2000),
    updatedAt: at(2000),
  },
  {
    ...decisionBase,
    id: ids.linkedDecision,
    identifier: "D-00003-EXA",
    projectId: ids.visibleProject,
    title: "Linked to both issues",
    status: "accepted" as const,
    decision: "Tie the work together.",
    choices: hiddenApproval,
    selectedOptionId: "approve-document",
    acceptedAt: at(1000),
    acceptedByUserId: ids.admin,
    createdAt: at(1000),
    updatedAt: at(1000),
  },
];

const decisionIssueRows = [
  { organisationId: ids.org, decisionId: ids.linkedDecision, issueId: ids.visibleIssue },
  { organisationId: ids.org, decisionId: ids.linkedDecision, issueId: ids.hiddenIssue },
];

const adminRecord = { userId: ids.admin, displayName: "Admin", available: true, kind: "human" };
const linkedSnapshot = {
  identifier: "D-00003-EXA",
  title: "Linked to both issues",
  issues: {
    items: [
      { id: ids.visibleIssue, identifier: "EXA-1", title: "Visible work" },
      { id: ids.hiddenIssue, identifier: "HID-1", title: "Hidden work" },
    ],
    count: 2,
  },
  supersedesId: null,
  supersedes: null,
  supersededById: null,
  supersededBy: null,
  choices: null,
  selectedOptionId: null,
  answerNotes: null,
  recordedBy: adminRecord,
};
const supersedingSnapshot = {
  identifier: "D-00002-EXA",
  title: "Supersedes the hidden proposal",
  issues: { items: [], count: 0 },
  supersedesId: ids.hiddenDecision,
  supersedes: {
    id: ids.hiddenDecision,
    identifier: "D-00001-HID",
    title: "Hidden proposal",
    status: "proposed",
  },
  supersededById: null,
  supersededBy: null,
  choices: hiddenApproval,
  requiredApprover: adminRecord,
  requiredApprovers: [adminRecord],
  selectedOptionId: null,
  answerNotes: null,
  recordedBy: adminRecord,
};

const revisionRows = [
  {
    id: ids.linkedRevision,
    organisationId: ids.org,
    decisionId: ids.linkedDecision,
    number: 1,
    snapshot: linkedSnapshot,
    savedAt: at(1000),
    savedBy: adminRecord,
    changedFields: ["created"],
  },
  {
    id: ids.supersedingRevision,
    organisationId: ids.org,
    decisionId: ids.supersedingDecision,
    number: 1,
    snapshot: supersedingSnapshot,
    savedAt: at(2000),
    savedBy: adminRecord,
    changedFields: ["created"],
  },
];

type Mode = "organisation" | "scoped";
type Api = {
  readonly moveIssueIntoHiddenProject: () => Effect.Effect<void, unknown>;
  readonly create: (member: Member, input: NewDecisionInput) => Effect.Effect<unknown, unknown>;
  readonly setMode: (mode: Mode) => Effect.Effect<void, unknown>;
  readonly member: (userId: string) => Effect.Effect<Member, unknown>;
  readonly list: (
    member: Member,
    query?: { readonly limit?: number; readonly cursor?: string; readonly issue?: string },
  ) => Effect.Effect<
    { readonly items: readonly { readonly id: string; readonly canAnswer: boolean }[] },
    unknown
  >;
  readonly count: (member: Member) => Effect.Effect<unknown, unknown>;
  readonly get: (
    member: Member,
    reference: string,
  ) => Effect.Effect<
    {
      readonly id: string;
      readonly canAnswer: boolean;
      readonly supersedesId: string | null;
      readonly supersedes: unknown;
    },
    unknown
  >;
  readonly revisions: (
    member: Member,
    decisionId: string,
  ) => Effect.Effect<{ readonly items: readonly { readonly id: string }[] }, unknown>;
  readonly revision: (
    member: Member,
    decisionId: string,
    revisionId: string,
  ) => Effect.Effect<
    {
      readonly snapshot: unknown;
    },
    unknown
  >;
};
type Harness = (mode: Mode, use: (api: Api) => Effect.Effect<void, unknown>) => Promise<void>;

function sqliteApi(db: SqliteDatabase): Api {
  return {
    moveIssueIntoHiddenProject: () =>
      db
        .update(sqlite.issues)
        .set({
          projectId: ids.hiddenProject,
          stateId: ids.hiddenState,
          number: 2,
          identifier: "HID-2",
        })
        .where(eq(sqlite.issues.id, ids.visibleIssue))
        .pipe(Effect.andThen(db.insert(sqlite.issueAliases).values(movedKey)), Effect.asVoid),
    create: (member, input) =>
      createDecisionSqlite(
        sqliteIssueActivity(db, () => Effect.void),
        member,
        input,
      ),
    setMode: (mode) =>
      db
        .update(sqlite.organisations)
        .set({ initiativeAccessMode: mode })
        .where(eq(sqlite.organisations.id, ids.org))
        .pipe(Effect.asVoid),
    member: (userId) =>
      db
        .select()
        .from(sqlite.users)
        .where(eq(sqlite.users.id, userId))
        .pipe(Effect.map(([row]) => row!)),
    list: (member, query = {}) => listDecisionsSqlite(db, member, query),
    count: (member) => countDecisionsSqlite(db, member, {}),
    get: (member, reference) => getDecisionSqlite(db, member, reference),
    revisions: (member, decisionId) => listRevisionsSqlite(db, member, decisionId, {}),
    revision: (member, decisionId, revisionId) =>
      getRevisionSqlite(db, member, decisionId, revisionId),
  };
}

function postgresApi(db: PgDb): Api {
  return {
    moveIssueIntoHiddenProject: () =>
      db
        .update(postgres.issues)
        .set({
          projectId: ids.hiddenProject,
          stateId: ids.hiddenState,
          number: 2,
          identifier: "HID-2",
        })
        .where(eq(postgres.issues.id, ids.visibleIssue))
        .pipe(Effect.andThen(db.insert(postgres.issueAliases).values(movedKey)), Effect.asVoid),
    create: (member, input) =>
      db.transaction((tx) => createDecisionWith(decisionWritesPostgres(tx, member), member, input)),
    setMode: (mode) =>
      db
        .update(postgres.organisations)
        .set({ initiativeAccessMode: mode })
        .where(eq(postgres.organisations.id, ids.org))
        .pipe(Effect.asVoid),
    member: (userId) =>
      db
        .select()
        .from(postgres.users)
        .where(eq(postgres.users.id, userId))
        .pipe(Effect.map(([row]) => row!)),
    list: (member, query = {}) => listDecisionsPostgres(db, member, query),
    count: (member) => countDecisionsPostgres(db, member, {}),
    get: (member, reference) => getDecisionPostgres(db, member, reference),
    revisions: (member, decisionId) => listRevisionsPostgres(db, member, decisionId, {}),
    revision: (member, decisionId, revisionId) =>
      getRevisionPostgres(db, member, decisionId, revisionId),
  };
}

function seedSqlite(db: SqliteDatabase) {
  return Effect.gen(function* () {
    yield* db
      .insert(sqlite.organisations)
      .values([{ id: ids.org, provider: "dev", externalId: "decision-reads-scope" }]);
    yield* db.insert(sqlite.users).values(userRows);
    yield* db.insert(sqlite.initiatives).values(initiativeRows);
    yield* db.insert(sqlite.initiativeMemberships).values(membershipRows);
    yield* db.insert(sqlite.projects).values(projectRows);
    yield* db
      .insert(sqlite.states)
      .values(stateRows.map((state) => ({ ...state, ...workflowStateNameValues(state) })));
    yield* db
      .insert(sqlite.issues)
      .values(issueRows.map((row) => ({ ...row, ...issueTextValues(row) })));
    yield* insertIssueDocumentsSqlite(db, hiddenDocument);
    yield* db
      .insert(sqlite.decisions)
      .values(decisionRows.map((row) => ({ ...row, ...decisionTextValues(row) })));
    yield* db.insert(sqlite.decisionIssues).values(decisionIssueRows);
    yield* db.insert(sqlite.decisionRevisions).values(revisionRows);
  });
}

function seedPostgres(db: PgDb) {
  return Effect.gen(function* () {
    yield* db
      .insert(postgres.organisations)
      .values([{ id: ids.org, provider: "dev", externalId: "decision-reads-scope" }]);
    yield* db.insert(postgres.users).values(userRows);
    yield* db.insert(postgres.initiatives).values(initiativeRows);
    yield* db.insert(postgres.initiativeMemberships).values(membershipRows);
    yield* db.insert(postgres.projects).values(projectRows);
    yield* db.insert(postgres.states).values(stateRows);
    yield* db.insert(postgres.issues).values(issueRows);
    yield* insertIssueDocumentsPostgres(db, hiddenDocument);
    yield* db.insert(postgres.decisions).values(decisionRows);
    yield* db.insert(postgres.decisionIssues).values(decisionIssueRows);
    yield* db.insert(postgres.decisionRevisions).values(revisionRows);
  });
}

const sqliteHarness: Harness = (mode, use) =>
  withSqlite((db) =>
    seedSqlite(db).pipe(
      Effect.andThen(sqliteApi(db).setMode(mode)),
      Effect.andThen(use(sqliteApi(db))),
    ),
  );

async function withPostgres<A>(use: (db: PgDb) => Effect.Effect<A, unknown, Scope.Scope>) {
  const local = localDatabase(testDatabase!);
  const name = `decision_scope_${crypto.randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Client(local.settings(local.database));
  await admin.connect();
  await admin.query(`CREATE DATABASE "${name}"`);
  const url = local.urlFor(name);
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* Database;
        yield* migrate(db, { migrationsFolder });
      }).pipe(Effect.provide(databaseLayer(url, 2))),
    );
    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* Database;
          return yield* use(db);
        }).pipe(Effect.provide(databaseLayer(url))),
      ),
    );
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.end();
  }
}

const postgresHarness: Harness = (mode, use) =>
  withPostgres((db) =>
    seedPostgres(db).pipe(
      Effect.andThen(postgresApi(db).setMode(mode)),
      Effect.andThen(use(postgresApi(db))),
    ),
  ).then(() => undefined);

const titles = (page: { readonly items: readonly { readonly id: string }[] }) =>
  page.items.map((item) => item.id).sort();

function contract(harness: Harness) {
  test("organisation mode lets every member read the organisation's decisions and counts", () =>
    harness("organisation", (api) =>
      Effect.gen(function* () {
        const viewer = yield* api.member(ids.viewer);
        const page = yield* api.list(viewer);
        expect(titles(page)).toEqual(
          [
            ids.visibleDecision,
            ids.hiddenDecision,
            ids.supersedingDecision,
            ids.linkedDecision,
          ].sort(),
        );
        expect(yield* api.count(viewer)).toMatchObject({ total: 4 });
        expect(yield* api.get(viewer, ids.hiddenDecision)).toMatchObject({
          id: ids.hiddenDecision,
        });
      }),
    ));

  test("scoped mode limits lists and counts to the caller's initiative branch", () =>
    harness("scoped", (api) =>
      Effect.gen(function* () {
        const viewer = yield* api.member(ids.viewer);
        expect(titles(yield* api.list(viewer))).toEqual(
          [ids.visibleDecision, ids.supersedingDecision, ids.linkedDecision].sort(),
        );
        expect(yield* api.count(viewer)).toEqual({
          proposed: 1,
          accepted: 2,
          rejected: 0,
          superseded: 0,
          withdrawn: 0,
          total: 3,
        });
        const admin = yield* api.member(ids.admin);
        expect(yield* api.count(admin)).toMatchObject({ total: 4 });
      }),
    ));

  test("scoped mode answers a hidden decision with the plain 404", () =>
    harness("scoped", (api) =>
      Effect.gen(function* () {
        const viewer = yield* api.member(ids.viewer);
        expect(yield* Effect.flip(api.get(viewer, ids.hiddenDecision))).toMatchObject({
          status: 404,
          type: "about:blank",
        });
      }),
    ));

  test("organisation mode keeps the legacy typed 404 for a missing decision", () =>
    harness("organisation", (api) =>
      Effect.gen(function* () {
        const viewer = yield* api.member(ids.viewer);
        expect(yield* Effect.flip(api.get(viewer, "D-99999-EXA"))).toMatchObject({
          status: 404,
          type: "https://httpstatuses.com/404",
        });
      }),
    ));

  test("a waiting member is refused lists and counts, and sees no decision", () =>
    harness("scoped", (api) =>
      Effect.gen(function* () {
        const waiting = yield* api.member(ids.waiting);
        expect(yield* Effect.flip(api.list(waiting))).toMatchObject({
          status: 403,
          type: "urn:subspace:problem:initiative-access-required",
        });
        expect(yield* Effect.flip(api.count(waiting))).toMatchObject({ status: 403 });
        expect(yield* Effect.flip(api.get(waiting, ids.visibleDecision))).toMatchObject({
          status: 404,
        });
      }),
    ));

  test("answering follows initiative access, not only the decision's own state", () =>
    harness("scoped", (api) =>
      Effect.gen(function* () {
        const viewer = yield* api.member(ids.viewer);
        const contributor = yield* api.member(ids.contributor);
        expect(yield* api.get(viewer, ids.visibleDecision)).toMatchObject({ canAnswer: false });
        expect(yield* api.get(contributor, ids.visibleDecision)).toMatchObject({ canAnswer: true });
      }),
    ));

  test("a revision drops issues and supersession the caller cannot read", () =>
    harness("scoped", (api) =>
      Effect.gen(function* () {
        const viewer = yield* api.member(ids.viewer);
        const page = yield* api.revisions(viewer, ids.linkedDecision);
        expect(page.items.map((item) => item.id)).toEqual([ids.linkedRevision]);
        const detail = yield* api.revision(viewer, ids.linkedDecision, ids.linkedRevision);
        expect(detail.snapshot).toMatchObject({
          issues: { items: [{ id: ids.visibleIssue, identifier: "EXA-1" }], count: 1 },
        });
        const superseding = yield* api.revision(
          viewer,
          ids.supersedingDecision,
          ids.supersedingRevision,
        );
        expect(superseding.snapshot).toMatchObject({
          supersedesId: null,
          supersedes: null,
          choices: null,
          requiredApprover: null,
          requiredApprovers: [],
        });
      }),
    ));

  test("linked issues and saved revision issues follow the issue's current project scope", () =>
    harness("scoped", (api) =>
      Effect.gen(function* () {
        const viewer = yield* api.member(ids.viewer);
        expect(yield* api.get(viewer, ids.linkedDecision)).toMatchObject({
          issues: { items: [{ id: ids.visibleIssue }], count: 1 },
        });
        yield* api.moveIssueIntoHiddenProject();
        expect(yield* api.get(viewer, ids.linkedDecision)).toMatchObject({
          issues: { items: [], count: 0 },
        });
        const detail = yield* api.revision(viewer, ids.linkedDecision, ids.linkedRevision);
        expect(detail.snapshot).toMatchObject({ issues: { items: [], count: 0 } });
      }),
    ));

  test("no key of an issue in a hidden project lists its decisions", () =>
    harness("scoped", (api) =>
      Effect.gen(function* () {
        const viewer = yield* api.member(ids.viewer);
        const admin = yield* api.member(ids.admin);
        expect(titles(yield* api.list(viewer, { issue: "EXA-1" }))).toEqual([ids.linkedDecision]);
        yield* api.moveIssueIntoHiddenProject();
        for (const issue of ["EXA-1", "HID-2", ids.visibleIssue]) {
          expect(titles(yield* api.list(viewer, { issue })), issue).toEqual([]);
          expect(titles(yield* api.list(admin, { issue })), issue).toEqual([ids.linkedDecision]);
        }
      }),
    ));

  test("an administrator in scoped mode reads a revision with every issue and supersession", () =>
    harness("scoped", (api) =>
      Effect.gen(function* () {
        const admin = yield* api.member(ids.admin);
        const detail = yield* api.revision(admin, ids.linkedDecision, ids.linkedRevision);
        expect(detail.snapshot).toMatchObject({ issues: { count: 2 } });
      }),
    ));

  test("a contributor's supersession preserves the complete decision revision", () =>
    harness("scoped", (api) =>
      Effect.gen(function* () {
        const contributor = yield* api.member(ids.contributor);
        yield* api.create(contributor, {
          projectId: ids.visibleProject,
          supersedesId: ids.linkedDecision,
          title: "Replace the old decision",
          decision: "Use the new approach.",
          decidedOn: "2026-12-01",
          status: "accepted",
          tags: [],
        });
        const admin = yield* api.member(ids.admin);
        const page = yield* api.revisions(admin, ids.linkedDecision);
        expect(page.items).toHaveLength(2);
        const latest = page.items[0]!;
        const full = yield* api.revision(admin, ids.linkedDecision, latest.id);
        expect(full.snapshot).toMatchObject({
          status: "superseded",
          revisionNumber: 2,
          issues: { count: 2 },
          choices: hiddenApproval,
          selectedOptionId: "approve-document",
        });
        const restricted = yield* api.revision(contributor, ids.linkedDecision, latest.id);
        expect(restricted.snapshot).toMatchObject({
          issues: { count: 1 },
          choices: null,
          selectedOptionId: null,
        });
      }),
    ));

  test("an unknown revision of a visible decision is the scoped 404", () =>
    harness("scoped", (api) =>
      Effect.gen(function* () {
        const viewer = yield* api.member(ids.viewer);
        expect(yield* Effect.flip(api.revision(viewer, ids.linkedDecision, id(99)))).toMatchObject({
          status: 404,
          type: "about:blank",
        });
      }),
    ));

  test("an unknown revision of a visible decision keeps the legacy typed 404 in organisation mode", () =>
    harness("organisation", (api) =>
      Effect.gen(function* () {
        const viewer = yield* api.member(ids.viewer);
        expect(yield* Effect.flip(api.revision(viewer, ids.linkedDecision, id(99)))).toMatchObject({
          status: 404,
          type: "https://httpstatuses.com/404",
        });
      }),
    ));
}

describe("SQLite decision reads under initiative access", () => {
  contract(sqliteHarness);
});

describe.skipIf(!testDatabase)("PostgreSQL decision reads under initiative access", () => {
  contract(postgresHarness);
});
