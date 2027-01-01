import { agentNameValues } from "../src/db/sqlite-agent-name";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect, type Scope } from "effect";
import { Database, databaseLayer } from "../src/db";
import type { SqliteDatabase } from "../src/db/sqlite";
import { decisionTextValues } from "../src/db/sqlite-decision-text";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { encodeCursor } from "../src/paging";
import * as postgres from "../src/schema";
import type { DecisionFilters, DecisionListQuery } from "../src/stores/decision-reads/contract";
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
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];
type Page = Effect.Success<ReturnType<typeof listDecisionsSqlite>>;
type Counts = Effect.Success<ReturnType<typeof countDecisionsSqlite>>;
type Detail = Effect.Success<ReturnType<typeof getDecisionSqlite>>;
type RevisionPage = Effect.Success<ReturnType<typeof listRevisionsSqlite>>;
type RevisionDetail = Effect.Success<ReturnType<typeof getRevisionSqlite>>;
type Reads = {
  readonly list: (query: DecisionListQuery, userId?: string) => Effect.Effect<Page, unknown>;
  readonly count: (query: DecisionFilters, userId?: string) => Effect.Effect<Counts, unknown>;
  readonly get: (reference: string, userId?: string) => Effect.Effect<Detail, unknown>;
  readonly revisions: (
    id: string,
    query?: { readonly limit?: number; readonly cursor?: string },
    userId?: string,
  ) => Effect.Effect<RevisionPage, unknown>;
  readonly revision: (
    id: string,
    revisionId: string,
    userId?: string,
  ) => Effect.Effect<RevisionDetail, unknown>;
};
type Harness = (use: (reads: Reads) => Effect.Effect<void, unknown>) => Promise<void>;

const id = (n: number) =>
  `00000000-0000-4000-8000-${(0xc00000 + n).toString(16).padStart(12, "0")}`;
const at = (milliseconds: number) => new Date(Date.UTC(2026, 11, 1, 9) + milliseconds);

const ids = {
  org: id(1),
  foreign: id(2),
  owner: id(10),
  ada: id(11),
  pioneer: id(12),
  former: id(13),
  foreignUser: id(14),
  nav: id(20),
  old: id(21),
  foreignProject: id(22),
  navState: id(30),
  oldState: id(31),
  foreignState: id(32),
  issueOne: id(40),
  issueTwo: id(41),
  issueTen: id(42),
  foreignIssue: id(43),
  alpha: id(50),
  beta: id(51),
  gamma: id(52),
  delta: id(53),
  oldDecision: id(54),
  foreignDecision: id(55),
  revisionOne: id(60),
  revisionTwo: id(61),
  unknown: id(99),
};

const organisationRows = [
  { id: ids.org, provider: "dev" as const, externalId: "decision-reads-store" },
  { id: ids.foreign, provider: "dev" as const, externalId: "decision-reads-foreign" },
];

const userRows: (typeof sqlite.users.$inferInsert)[] = [
  {
    id: ids.owner,
    organisationId: ids.org,
    subject: "owner@example.com",
    displayName: "Owner",
    role: "admin",
  },
  { id: ids.ada, organisationId: ids.org, subject: "ada@example.com", displayName: "Ada" },
  {
    id: ids.pioneer,
    organisationId: ids.org,
    subject: "pioneer@example.com",
    ...agentNameValues({ name: "Pioneer" }),
    agentRank: "captain",
    agentFleet: "alpha",
    agentModel: "example-model",
    registeredById: ids.owner,
    agentIrcNick: "pioneer",
    username: "pioneer",
  },
  {
    id: ids.former,
    organisationId: ids.org,
    subject: "former@example.com",
    displayName: "Former",
    active: false,
  },
  {
    id: ids.foreignUser,
    organisationId: ids.foreign,
    subject: "foreign@example.com",
    displayName: "Foreign",
    role: "admin",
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
  {
    id: ids.old,
    organisationId: ids.org,
    key: "OLD",
    name: "Old board",
    leadId: ids.owner,
    createdByUserId: ids.owner,
    defaultStateId: ids.oldState,
    archivedAt: at(0),
  },
  {
    id: ids.foreignProject,
    organisationId: ids.foreign,
    key: "FOR",
    name: "Foreign",
    leadId: ids.foreignUser,
    createdByUserId: ids.foreignUser,
    defaultStateId: ids.foreignState,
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
  {
    id: ids.oldState,
    organisationId: ids.org,
    projectId: ids.old,
    name: "Todo",
    type: "unstarted" as const,
    position: 1,
    isDefault: true,
  },
  {
    id: ids.foreignState,
    organisationId: ids.foreign,
    projectId: ids.foreignProject,
    name: "Todo",
    type: "unstarted" as const,
    position: 1,
    isDefault: true,
  },
];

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
  {
    id: ids.issueTen,
    organisationId: ids.org,
    projectId: ids.nav,
    number: 10,
    identifier: "NAV-10",
    title: "Logout flow",
    summary: "Sign out",
    stateId: ids.navState,
    createdById: ids.owner,
  },
  {
    id: ids.foreignIssue,
    organisationId: ids.foreign,
    projectId: ids.foreignProject,
    number: 1,
    identifier: "FOR-1",
    title: "Foreign issue",
    summary: "Private",
    stateId: ids.foreignState,
    createdById: ids.foreignUser,
  },
];

type DecisionSeed = typeof postgres.decisions.$inferInsert;

const decisionRows: DecisionSeed[] = [
  {
    id: ids.alpha,
    organisationId: ids.org,
    identifier: "D-00001-NAV",
    projectId: ids.nav,
    recordedById: ids.owner,
    title: "Adopt the Ångström login",
    decidedOn: "2026-12-01",
    status: "accepted",
    decision: "Use single sign-on.",
    context: "Users asked for it.",
    why: "Fewer passwords.",
    implications: "Plan the rollout.",
    alternatives: "Keep passwords.",
    tags: ["auth", "design"],
    supersedesId: ids.delta,
    madeByType: "human",
    madeByUserId: ids.ada,
    evidenceKind: "subspaceComment",
    evidenceReference: "comment-7",
    acceptedAt: at(0),
    acceptedByUserId: ids.owner,
    version: 2,
    createdAt: at(0),
    updatedAt: at(0),
  },
  {
    id: ids.beta,
    organisationId: ids.org,
    identifier: "D-00002-NAV",
    projectId: ids.nav,
    recordedById: ids.owner,
    title: "Döner stand 100% fine",
    decidedOn: "2026-12-01",
    status: "proposed",
    decision: "Keep the kiosk open late.",
    tags: ["design-system"],
    madeByType: "human",
    madeByUserId: ids.former,
    createdAt: at(1500),
    updatedAt: at(1500),
  },
  {
    id: ids.gamma,
    organisationId: ids.org,
    identifier: "D-00003-KV",
    projectId: ids.nav,
    recordedById: ids.pioneer,
    title: "Istanbul rollout",
    decidedOn: "2026-12-01",
    status: "rejected",
    decision: "Ship in İZMİR first.",
    context: "Check ΟΣ before shipping.",
    madeByType: "agent",
    madeByAgentName: "Pioneer",
    madeByAgentRank: "captain",
    madeByAgentModel: "example-model",
    rejectedAt: at(1500),
    rejectedByUserId: ids.owner,
    createdAt: at(1500),
    updatedAt: at(1500),
  },
  {
    id: ids.delta,
    organisationId: ids.org,
    identifier: "D-00004-NAV",
    projectId: ids.nav,
    recordedById: ids.owner,
    title: "Archive the legacy_board",
    decidedOn: "2026-12-01",
    status: "superseded",
    decision: "Remove 50% of the old board.",
    context: "Follow up on D-00003-KV.",
    supersededById: ids.alpha,
    madeByType: "human",
    madeByUserId: ids.ada,
    createdAt: at(2000),
    updatedAt: at(2000),
  },
  {
    id: ids.oldDecision,
    organisationId: ids.org,
    identifier: "D-00001-OLD",
    projectId: ids.old,
    recordedById: ids.owner,
    title: "Old board",
    decidedOn: "2026-12-01",
    status: "accepted",
    decision: "Keep the board.",
    tags: ["legacy"],
    madeByType: "human",
    madeByUserId: ids.owner,
    acceptedAt: at(0),
    acceptedByUserId: ids.owner,
    createdAt: at(0),
    updatedAt: at(0),
  },
  {
    id: ids.foreignDecision,
    organisationId: ids.foreign,
    identifier: "D-00001-FOR",
    projectId: ids.foreignProject,
    recordedById: ids.foreignUser,
    title: "Foreign decision",
    decidedOn: "2026-12-01",
    status: "accepted",
    decision: "Stay private.",
    madeByType: "human",
    madeByUserId: ids.foreignUser,
    acceptedAt: at(0),
    acceptedByUserId: ids.foreignUser,
    createdAt: at(0),
    updatedAt: at(0),
  },
];

const decisionIssueRows = [
  { organisationId: ids.org, decisionId: ids.alpha, issueId: ids.issueOne },
  { organisationId: ids.org, decisionId: ids.alpha, issueId: ids.issueTen },
  { organisationId: ids.org, decisionId: ids.beta, issueId: ids.issueTwo },
  { organisationId: ids.foreign, decisionId: ids.foreignDecision, issueId: ids.foreignIssue },
];

const issueAliasRows = [
  { organisationId: ids.org, identifier: "OLD-7", issueId: ids.issueOne },
  // The key that NAV-2 holds now was NAV-10's.
  { organisationId: ids.org, identifier: "NAV-2", issueId: ids.issueTen },
  { organisationId: ids.foreign, identifier: "NAV-99", issueId: ids.foreignIssue },
];

const ownerRecord = { userId: ids.owner, displayName: "Owner", available: true, kind: "human" };
const revisionRows = [
  {
    id: ids.revisionOne,
    organisationId: ids.org,
    decisionId: ids.alpha,
    number: 1,
    snapshot: {
      identifier: "D-00001-NAV",
      title: "Adopt the login",
      madeByUserId: ids.ada,
      recordedBy: ownerRecord,
    },
    savedAt: at(0),
    savedBy: ownerRecord,
    changedFields: ["created"],
  },
  {
    id: ids.revisionTwo,
    organisationId: ids.org,
    decisionId: ids.alpha,
    number: 2,
    snapshot: {
      identifier: "D-00001-NAV",
      title: "Adopt the Ångström login",
      madeByUserId: ids.ada,
      recordedBy: ownerRecord,
    },
    savedAt: at(2000),
    savedBy: ownerRecord,
    changedFields: ["title", "status"],
  },
];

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
    yield* db.insert(sqlite.issueAliases).values(issueAliasRows);
    yield* db
      .insert(sqlite.decisions)
      .values(decisionRows.map((row) => ({ ...row, ...decisionTextValues(row) })));
    yield* db.insert(sqlite.decisionIssues).values(decisionIssueRows);
    yield* db.insert(sqlite.decisionRevisions).values(revisionRows);
  });
}

function seedPostgres(db: PgDb) {
  return Effect.gen(function* () {
    yield* db.insert(postgres.organisations).values(organisationRows);
    yield* db.insert(postgres.users).values(userRows);
    yield* db.insert(postgres.projects).values(projectRows);
    yield* db.insert(postgres.states).values(stateRows);
    yield* db.insert(postgres.issues).values(issueRows);
    yield* db.insert(postgres.issueAliases).values(issueAliasRows);
    yield* db.insert(postgres.decisions).values(decisionRows);
    yield* db.insert(postgres.decisionIssues).values(decisionIssueRows);
    yield* db.insert(postgres.decisionRevisions).values(revisionRows);
  });
}

function sqliteReads(db: SqliteDatabase): Reads {
  const load = (id: string = ids.owner) =>
    db
      .select()
      .from(sqlite.users)
      .where(eq(sqlite.users.id, id))
      .pipe(
        Effect.flatMap(([row]) =>
          row ? Effect.succeed(row) : Effect.die("Expected the seeded member."),
        ),
      );
  return {
    list: (query, userId) =>
      Effect.flatMap(load(userId), (scope) => listDecisionsSqlite(db, scope, query)),
    count: (query, userId) =>
      Effect.flatMap(load(userId), (scope) => countDecisionsSqlite(db, scope, query)),
    get: (reference, userId) =>
      Effect.flatMap(load(userId), (scope) => getDecisionSqlite(db, scope, reference)),
    revisions: (decisionId, query = {}, userId) =>
      Effect.flatMap(load(userId), (scope) => listRevisionsSqlite(db, scope, decisionId, query)),
    revision: (decisionId, revisionId, userId) =>
      Effect.flatMap(load(userId), (scope) => getRevisionSqlite(db, scope, decisionId, revisionId)),
  };
}

function postgresReads(db: PgDb): Reads {
  const load = (id: string = ids.owner) =>
    db
      .select()
      .from(postgres.users)
      .where(eq(postgres.users.id, id))
      .pipe(
        Effect.flatMap(([row]) =>
          row ? Effect.succeed(row) : Effect.die("Expected the seeded member."),
        ),
      );
  return {
    list: (query, userId) =>
      Effect.flatMap(load(userId), (scope) => listDecisionsPostgres(db, scope, query)),
    count: (query, userId) =>
      Effect.flatMap(load(userId), (scope) => countDecisionsPostgres(db, scope, query)),
    get: (reference, userId) =>
      Effect.flatMap(load(userId), (scope) => getDecisionPostgres(db, scope, reference)),
    revisions: (decisionId, query = {}, userId) =>
      Effect.flatMap(load(userId), (scope) => listRevisionsPostgres(db, scope, decisionId, query)),
    revision: (decisionId, revisionId, userId) =>
      Effect.flatMap(load(userId), (scope) =>
        getRevisionPostgres(db, scope, decisionId, revisionId),
      ),
  };
}

async function withPostgres<A, E>(use: (db: PgDb) => Effect.Effect<A, E, Scope.Scope>): Promise<A> {
  const fixture = await isolatedDatabase("decision_reads_store");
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

const sqliteHarness: Harness = (use) =>
  withSqlite((db) => seedSqlite(db).pipe(Effect.andThen(use(sqliteReads(db)))));

const postgresHarness: Harness = (use) =>
  withPostgres((db) => seedPostgres(db).pipe(Effect.andThen(use(postgresReads(db)))));

/** The cursor a client would send, with its decision ID in upper case, which the API also accepts. */
function uppercaseIdCursor(cursor: string) {
  const [time, decisionId] = Buffer.from(cursor, "base64").toString("utf8").split("|");
  return encodeCursor(time!, decisionId!.toUpperCase());
}

const identifiers = (page: { readonly items: readonly { readonly identifier: string }[] }) =>
  page.items.map((item) => item.identifier);
const itemIds = (page: { readonly items: readonly { readonly id: string }[] }) =>
  page.items.map((item) => item.id);

function contract(harness: Harness) {
  test("lists decisions newest first and orders decisions created at the same time by ID", () =>
    harness((reads) =>
      Effect.gen(function* () {
        const page = yield* reads.list({});
        expect(itemIds(page)).toEqual([ids.delta, ids.gamma, ids.beta, ids.oldDecision, ids.alpha]);
        expect(page.nextCursor).toBeNull();
      }),
    ));

  test("pages through tied creation times with cursors that resume after the last item", () =>
    harness((reads) =>
      Effect.gen(function* () {
        const first = yield* reads.list({ limit: 2 });
        expect(itemIds(first)).toEqual([ids.delta, ids.gamma]);
        expect(first.nextCursor).toBeString();
        const second = yield* reads.list({ limit: 2, cursor: first.nextCursor! });
        expect(itemIds(second)).toEqual([ids.beta, ids.oldDecision]);
        const third = yield* reads.list({ limit: 2, cursor: second.nextCursor! });
        expect(itemIds(third)).toEqual([ids.alpha]);
        expect(third.nextCursor).toBeNull();
      }),
    ));

  test("accepts an upper-case cursor ID and refuses a malformed cursor with 400", () =>
    harness((reads) =>
      Effect.gen(function* () {
        const first = yield* reads.list({ limit: 2 });
        const second = yield* reads.list({
          limit: 2,
          cursor: uppercaseIdCursor(first.nextCursor!),
        });
        expect(itemIds(second)).toEqual([ids.beta, ids.oldDecision]);
        expect(yield* Effect.flip(reads.list({ cursor: "not-a-cursor" }))).toMatchObject({
          status: 400,
        });
      }),
    ));

  test("returns full decision details with the provenance, availability and links they carry", () =>
    harness((reads) =>
      Effect.gen(function* () {
        expect(yield* reads.get(ids.alpha)).toMatchObject({
          id: ids.alpha,
          identifier: "D-00001-NAV",
          title: "Adopt the Ångström login",
          status: "accepted",
          hasChoices: false,
          projectKey: "NAV",
          project: { id: ids.nav, name: "Navigation", archived: false },
          supersedes: {
            id: ids.delta,
            identifier: "D-00004-NAV",
            title: "Archive the legacy_board",
            status: "superseded",
          },
          supersededBy: null,
          issues: {
            items: [
              { decisionId: ids.alpha, id: ids.issueOne, identifier: "NAV-1", title: "Login flow" },
              {
                decisionId: ids.alpha,
                id: ids.issueTen,
                identifier: "NAV-10",
                title: "Logout flow",
              },
            ],
            count: 2,
          },
          tags: ["auth", "design"],
          madeBy: { userId: ids.ada, displayName: "Ada", available: true, kind: "human" },
          madeByUserId: ids.ada,
          recordedBy: { userId: ids.owner, displayName: "Owner", available: true, kind: "human" },
          recordedByUserId: ids.owner,
          recorderIrcAccount: null,
          evidenceKind: "subspaceComment",
          evidenceReference: "comment-7",
          version: 2,
          revisionNumber: 2,
          decidedOn: "2026-12-01",
          decision: "Use single sign-on.",
          context: "Users asked for it.",
          createdAt: at(0).toISOString(),
          acceptedAt: at(0).toISOString(),
          rejectedAt: null,
        });
        expect(yield* reads.get(ids.delta)).toMatchObject({
          supersedes: null,
          supersededBy: {
            id: ids.alpha,
            identifier: "D-00001-NAV",
            title: "Adopt the Ångström login",
            status: "accepted",
          },
        });
        expect(yield* reads.get(ids.gamma)).toMatchObject({
          madeBy: null,
          madeByType: "agent",
          madeByUserId: null,
          madeByAgentName: "Pioneer",
          madeByAgentRank: "captain",
          madeByAgentModel: "example-model",
          recordedBy: {
            userId: ids.pioneer,
            displayName: "Pioneer",
            available: true,
            kind: "agent",
          },
          recorderIrcAccount: "pioneer",
          rejectedByUserId: ids.owner,
          rejectedAt: at(1500).toISOString(),
        });
        expect(yield* reads.get(ids.beta)).toMatchObject({
          madeBy: { userId: ids.former, displayName: "Former", available: false, kind: "human" },
          recordedBy: { userId: ids.owner, available: true },
        });
        expect(yield* reads.get(ids.oldDecision)).toMatchObject({
          project: { id: ids.old, name: "Old board", archived: true },
        });
      }),
    ));

  test("resolves short and full references and upper-case UUIDs, and refuses unknown ones with 404", () =>
    harness((reads) =>
      Effect.gen(function* () {
        expect((yield* reads.get("d-00001-nav")).id).toBe(ids.alpha);
        expect((yield* reads.get("D-00001-OLD")).id).toBe(ids.oldDecision);
        expect((yield* reads.get(ids.alpha.toUpperCase())).id).toBe(ids.alpha);
        expect(yield* Effect.flip(reads.get("D-00001"))).toMatchObject({ status: 404 });
        expect(yield* Effect.flip(reads.get("D-99999-NAV"))).toMatchObject({ status: 404 });
        expect(yield* Effect.flip(reads.get(ids.unknown))).toMatchObject({ status: 404 });
      }),
    ));

  test("finds decisions by short and full identifiers in any project of the organisation", () =>
    harness((reads) =>
      Effect.gen(function* () {
        expect(identifiers(yield* reads.list({ q: "d-00003-kv" }))).toEqual(["D-00003-KV"]);
        expect(identifiers(yield* reads.list({ q: "D-00003-" }))).toEqual(["D-00003-KV"]);
        expect(identifiers(yield* reads.list({ q: "D-00003-K" }))).toEqual(["D-00003-KV"]);
        expect(identifiers(yield* reads.list({ q: "D-00001" }))).toEqual([
          "D-00001-OLD",
          "D-00001-NAV",
        ]);
        expect(identifiers(yield* reads.list({ q: "D-0000" }))).toEqual([
          "D-00004-NAV",
          "D-00003-KV",
          "D-00002-NAV",
          "D-00001-OLD",
          "D-00001-NAV",
        ]);
        expect(identifiers(yield* reads.list({ q: "D-09999" }))).toEqual([]);
        expect(yield* reads.count({ q: "D-0000" })).toMatchObject({ total: 5 });
        expect(identifiers(yield* reads.list({ q: "D-00001", project: "NAV" }))).toEqual([
          "D-00001-NAV",
        ]);
        expect(identifiers(yield* reads.list({ q: "D-00001", project: "old" }))).toEqual([
          "D-00001-OLD",
        ]);
      }),
    ));

  test("lists and counts full references by identifier across case variants, including the Kelvin sign", () =>
    harness((reads) =>
      Effect.gen(function* () {
        expect(identifiers(yield* reads.list({ q: "follow up on d-00003-kv" }))).toEqual([
          "D-00004-NAV",
        ]);
        for (const q of ["d-00003-kv", "  D-00003-kV  ", "D-00003-KV"]) {
          expect(identifiers(yield* reads.list({ q }))).toEqual(["D-00003-KV"]);
          expect(yield* reads.count({ q })).toMatchObject({ total: 1, rejected: 1 });
        }
      }),
    ));

  test("searches the six text fields with PostgreSQL's case mapping, literally and in order", () =>
    harness((reads) =>
      Effect.gen(function* () {
        expect(identifiers(yield* reads.list({ q: "ångström" }))).toEqual(["D-00001-NAV"]);
        expect(identifiers(yield* reads.list({ q: "ÅNGSTRÖM" }))).toEqual(["D-00001-NAV"]);
        expect(identifiers(yield* reads.list({ q: "Döner" }))).toEqual(["D-00002-NAV"]);
        expect(identifiers(yield* reads.list({ q: "istanbul" }))).toEqual(["D-00003-KV"]);
        expect(identifiers(yield* reads.list({ q: "izmir" }))).toEqual(["D-00003-KV"]);
        expect(identifiers(yield* reads.list({ q: "İZMİR" }))).toEqual(["D-00003-KV"]);
        expect(identifiers(yield* reads.list({ q: "ΟΣ" }))).toEqual(["D-00003-KV"]);
        expect(identifiers(yield* reads.list({ q: "  rollout  " }))).toEqual([
          "D-00003-KV",
          "D-00001-NAV",
        ]);
        expect(identifiers(yield* reads.list({ q: "keep" }))).toEqual([
          "D-00002-NAV",
          "D-00001-OLD",
          "D-00001-NAV",
        ]);
        expect(identifiers(yield* reads.list({ q: "%" }))).toEqual(["D-00004-NAV", "D-00002-NAV"]);
        expect(identifiers(yield* reads.list({ q: "50%" }))).toEqual(["D-00004-NAV"]);
        expect(identifiers(yield* reads.list({ q: "legacy_board" }))).toEqual(["D-00004-NAV"]);
        expect(identifiers(yield* reads.list({ q: "legacy board" }))).toEqual([]);
        expect(yield* reads.count({ q: "keep" })).toMatchObject({ total: 3, proposed: 1 });
      }),
    ));

  test("filters by exact tags, linked issues and maker type", () =>
    harness((reads) =>
      Effect.gen(function* () {
        expect(identifiers(yield* reads.list({ tag: "auth" }))).toEqual(["D-00001-NAV"]);
        expect(identifiers(yield* reads.list({ tag: "design" }))).toEqual(["D-00001-NAV"]);
        expect(identifiers(yield* reads.list({ tag: "desig" }))).toEqual([]);
        expect(identifiers(yield* reads.list({ tag: "design-system" }))).toEqual(["D-00002-NAV"]);
        expect(identifiers(yield* reads.list({ issue: "NAV-1" }))).toEqual(["D-00001-NAV"]);
        expect(identifiers(yield* reads.list({ issue: "nav-10" }))).toEqual(["D-00001-NAV"]);
        expect(identifiers(yield* reads.list({ issue: ids.issueTwo }))).toEqual(["D-00002-NAV"]);
        expect(identifiers(yield* reads.list({ issue: "NAV-99" }))).toEqual([]);
        expect(identifiers(yield* reads.list({ issue: "FOR-1" }))).toEqual([]);
        expect(yield* Effect.flip(reads.list({ issue: "bad" }))).toMatchObject({
          status: 400,
          errors: { issue: ["Use an issue ID or identifier such as BIO-42."] },
        });
        expect(identifiers(yield* reads.list({ madeByType: "agent" }))).toEqual(["D-00003-KV"]);
        expect(identifiers(yield* reads.list({ madeByType: "human" }))).toEqual([
          "D-00004-NAV",
          "D-00002-NAV",
          "D-00001-OLD",
          "D-00001-NAV",
        ]);
        expect(yield* reads.count({ issue: "NAV-1" })).toMatchObject({ accepted: 1, total: 1 });
      }),
    ));

  test("filters by an issue that moved under its old key, its own and its ID", () =>
    harness((reads) =>
      Effect.gen(function* () {
        for (const issue of ["OLD-7", "old-7", "NAV-1", ids.issueOne.toUpperCase()]) {
          expect(identifiers(yield* reads.list({ issue })), issue).toEqual(["D-00001-NAV"]);
          expect(yield* reads.count({ issue }), issue).toMatchObject({ accepted: 1, total: 1 });
        }
        // As everywhere, a key names the issue that had it first.
        expect(identifiers(yield* reads.list({ issue: "NAV-2" }))).toEqual(["D-00001-NAV"]);
        expect(identifiers(yield* reads.list({ issue: ids.issueTwo }))).toEqual(["D-00002-NAV"]);
      }),
    ));

  test("filters by status and project with lower-case keys, and counts by status", () =>
    harness((reads) =>
      Effect.gen(function* () {
        expect(identifiers(yield* reads.list({ status: ["accepted"] }))).toEqual([
          "D-00001-OLD",
          "D-00001-NAV",
        ]);
        expect(identifiers(yield* reads.list({ status: ["proposed", "superseded"] }))).toEqual([
          "D-00004-NAV",
          "D-00002-NAV",
        ]);
        expect(identifiers(yield* reads.list({ project: "nav", status: ["accepted"] }))).toEqual([
          "D-00001-NAV",
        ]);
        expect(identifiers(yield* reads.list({ project: "OLD" }))).toEqual(["D-00001-OLD"]);
        const selected = { projectIds: [ids.old.toUpperCase(), ids.foreignProject] };
        expect(identifiers(yield* reads.list({ ...selected, limit: 1 }))).toEqual(["D-00001-OLD"]);
        expect(yield* reads.count(selected)).toMatchObject({ accepted: 1, total: 1 });
        expect(yield* reads.count({ ...selected, project: "NAV" })).toMatchObject({ total: 0 });
        expect(identifiers(yield* reads.list({ projectIds: [] }))).toEqual([]);
        const both = { projectIds: [ids.nav, ids.old, ids.nav] };
        expect(yield* reads.count(both)).toMatchObject({ total: 5 });
        const subset = { projectIds: [ids.nav, ids.foreignProject] };
        const first = yield* reads.list({ ...subset, limit: 2 });
        expect(identifiers(first)).toEqual(["D-00004-NAV", "D-00003-KV"]);
        expect(first.nextCursor).toBeString();
        const rest = yield* reads.list({ ...subset, limit: 2, cursor: first.nextCursor! });
        expect(identifiers(rest)).toEqual(["D-00002-NAV", "D-00001-NAV"]);
        expect(rest.nextCursor).toBeNull();
        expect(identifiers(yield* reads.list({ project: ids.nav.toUpperCase() }))).toEqual([
          "D-00004-NAV",
          "D-00003-KV",
          "D-00002-NAV",
          "D-00001-NAV",
        ]);
        expect(yield* reads.count({})).toEqual({
          proposed: 1,
          accepted: 2,
          rejected: 1,
          superseded: 1,
          withdrawn: 0,
          total: 5,
        });
        expect(yield* reads.count({ project: "NAV" })).toEqual({
          proposed: 1,
          accepted: 1,
          rejected: 1,
          superseded: 1,
          withdrawn: 0,
          total: 4,
        });
        expect(yield* reads.count({ madeByType: "agent" })).toEqual({
          proposed: 0,
          accepted: 0,
          rejected: 1,
          superseded: 0,
          withdrawn: 0,
          total: 1,
        });
      }),
    ));

  test("keeps every organisation's decisions apart, including references and counts", () =>
    harness((reads) =>
      Effect.gen(function* () {
        expect(itemIds(yield* reads.list({}, ids.foreignUser))).toEqual([ids.foreignDecision]);
        expect(yield* reads.count({}, ids.foreignUser)).toMatchObject({ accepted: 1, total: 1 });
        expect(yield* reads.count({ issue: "FOR-1" }, ids.foreignUser)).toMatchObject({ total: 1 });
        expect(yield* Effect.flip(reads.get(ids.alpha, ids.foreignUser))).toMatchObject({
          status: 404,
        });
        expect(yield* Effect.flip(reads.get(ids.foreignDecision))).toMatchObject({ status: 404 });
        expect(yield* Effect.flip(reads.revisions(ids.alpha, {}, ids.foreignUser))).toMatchObject({
          status: 404,
        });
      }),
    ));

  test("lists a decision's revisions newest first and pages them", () =>
    harness((reads) =>
      Effect.gen(function* () {
        const page = yield* reads.revisions(ids.alpha);
        expect(page.items).toEqual([
          {
            id: ids.revisionTwo,
            number: 2,
            savedAt: at(2000).toISOString(),
            changedFields: ["title", "status"],
            savedBy: ownerRecord,
          },
          {
            id: ids.revisionOne,
            number: 1,
            savedAt: at(0).toISOString(),
            changedFields: ["created"],
            savedBy: ownerRecord,
          },
        ]);
        expect(page.nextCursor).toBeNull();
        const first = yield* reads.revisions(ids.alpha, { limit: 1 });
        expect(first.items.map((item) => item.number)).toEqual([2]);
        const second = yield* reads.revisions(ids.alpha, {
          limit: 1,
          cursor: first.nextCursor!,
        });
        expect(second.items.map((item) => item.number)).toEqual([1]);
        expect(second.nextCursor).toBeNull();
      }),
    ));

  test("returns the current decision as its only revision when none were saved", () =>
    harness((reads) =>
      Effect.gen(function* () {
        const page = yield* reads.revisions(ids.beta);
        expect(page.items).toEqual([
          {
            id: ids.beta,
            number: 1,
            savedAt: at(1500).toISOString(),
            changedFields: [],
            savedBy: { userId: ids.owner, displayName: "Owner", available: true, kind: "human" },
          },
        ]);
      }),
    ));

  test("shows a revision with its neighbours and the current version, and refuses unknown ones", () =>
    harness((reads) =>
      Effect.gen(function* () {
        expect(yield* reads.revision(ids.alpha, ids.revisionOne)).toEqual({
          revision: {
            id: ids.revisionOne,
            number: 1,
            savedAt: at(0).toISOString(),
            changedFields: ["created"],
            savedBy: ownerRecord,
          },
          snapshot: {
            identifier: "D-00001-NAV",
            title: "Adopt the login",
            madeByUserId: ids.ada,
            recordedBy: ownerRecord,
            madeBy: ownerRecord,
          },
          currentVersion: 2,
          currentRevisionNumber: 2,
          previousRevisionId: null,
          nextRevisionId: ids.revisionTwo,
        });
        expect(yield* reads.revision(ids.alpha, ids.revisionTwo)).toMatchObject({
          previousRevisionId: ids.revisionOne,
          nextRevisionId: null,
        });
        expect(yield* Effect.flip(reads.revision(ids.alpha, ids.unknown))).toMatchObject({
          status: 404,
        });
      }),
    ));
}

describe("SQLite decision reads", () => {
  contract(sqliteHarness);
});

describe.skipIf(!testDatabase)("PostgreSQL decision reads", () => {
  contract(postgresHarness);
});

describe.skipIf(!testDatabase)("decision reads agree across engines", () => {
  test("both engines return the same pages, counts, details and revisions", async () => {
    const collect = (reads: Reads) =>
      Effect.gen(function* () {
        const first = yield* reads.list({ limit: 2 });
        return {
          all: yield* reads.list({}),
          pages: [first, yield* reads.list({ limit: 2, cursor: first.nextCursor! })],
          counts: yield* reads.count({}),
          search: yield* reads.list({ q: "keep" }),
          tagged: yield* reads.list({ tag: "design" }),
          detail: yield* reads.get(ids.alpha),
          revisions: yield* reads.revisions(ids.alpha),
          revision: yield* reads.revision(ids.alpha, ids.revisionOne),
          fallback: yield* reads.revisions(ids.beta),
        };
      });
    const fromSqlite = await withSqlite((db) =>
      seedSqlite(db).pipe(Effect.andThen(collect(sqliteReads(db)))),
    );
    const fromPostgres = await withPostgres((db) =>
      seedPostgres(db).pipe(Effect.andThen(collect(postgresReads(db)))),
    );
    expect(fromSqlite).toEqual(fromPostgres);
  });
});
