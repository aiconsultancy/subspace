import { insertIssueDocumentsPostgres, insertIssueDocumentsSqlite } from "./issue-document-fixture";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { Effect, type Scope } from "effect";
import { acknowledgeDecisionOutcome, listDecisionOutcomes } from "../src/decision-outcomes";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import type { SqliteDatabase } from "../src/db/sqlite";
import { decisionTextValues } from "../src/db/sqlite-decision-text";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import { encodeCursor } from "../src/paging";
import * as postgres from "../src/schema";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];

const id = (n: number) =>
  `00000000-0000-4000-8000-${(0xa00000 + n).toString(16).padStart(12, "0")}`;
const at = (second: number) => new Date(Date.UTC(2026, 11, 1, 9, 0, second));

const ids = {
  organisation: id(1),
  alpha: id(10),
  beta: id(11),
  owner: id(20),
  captain: id(21),
  dispatcher: id(22),
  inactiveDispatcher: id(23),
  outsider: id(24),
  betaCaptain: id(25),
  retiredCaptain: id(26),
  demotedCaptain: id(27),
  project: id(40),
  projectState: id(41),
  newest: id(51),
  tieLow: id(52),
  tieHigh: id(53),
  oldest: id(54),
  delivered: id(55),
  rearRecorded: id(56),
  betaOutcome: id(57),
  retiredOutcome: id(58),
  demotedOutcome: id(59),
  unknown: id(99),
};

type Item = {
  readonly id: string;
  readonly identifier: string;
  readonly recordedByUserId: string;
  readonly status: "accepted" | "rejected";
  readonly version: number;
  readonly createdAt: string;
  readonly hasAnswerNotes: boolean;
  readonly designDocument?: string;
  readonly designRevision?: number;
  readonly revisionNotes?: string;
};

type Page = { readonly items: readonly Item[]; readonly nextCursor: string | null };

type Backend = {
  readonly member: (userId: string) => Effect.Effect<Member, unknown>;
  readonly list: (
    member: Member,
    fleetId: string,
    query: { readonly limit?: number; readonly cursor?: string },
  ) => Effect.Effect<Page, unknown>;
  readonly acknowledge: (
    member: Member,
    fleetId: string,
    outcomeId: string,
  ) => Effect.Effect<void, unknown>;
  readonly deliveredAt: (outcomeId: string) => Effect.Effect<Date | null, unknown>;
};

type Harness = (use: (backend: Backend) => Effect.Effect<void, unknown>) => Promise<void>;

const agent = (
  userId: string,
  displayName: string,
  agentRank: "captain" | "rearAdmiral",
  fleetId: string,
  fleetSlug: string,
  active = true,
): typeof sqlite.users.$inferInsert => ({
  id: userId,
  organisationId: ids.organisation,
  subject: `${displayName.toLowerCase()}@example.com`,
  ...agentNameValues({ name: displayName }),
  active,
  agentRank,
  agentFleet: fleetSlug,
  agentFleetId: fleetId,
  agentModel: "example-model",
  agentIrcNick: displayName,
  username: displayName,
  registeredById: ids.owner,
});

const organisationRows: (typeof sqlite.organisations.$inferInsert)[] = [
  { id: ids.organisation, provider: "dev", externalId: "decision-outcomes-store" },
];

const fleetRows: (typeof sqlite.fleets.$inferInsert)[] = [
  { id: ids.alpha, organisationId: ids.organisation, slug: "alpha", name: "Alpha" },
  { id: ids.beta, organisationId: ids.organisation, slug: "beta", name: "Beta" },
];

const userRows: (typeof sqlite.users.$inferInsert)[] = [
  {
    id: ids.owner,
    organisationId: ids.organisation,
    subject: "owner@example.com",
    displayName: "Owner",
    role: "admin",
  },
  agent(ids.captain, "Pioneer", "captain", ids.alpha, "alpha"),
  agent(ids.dispatcher, "Pelican", "rearAdmiral", ids.alpha, "alpha"),
  agent(ids.inactiveDispatcher, "Vireo", "rearAdmiral", ids.alpha, "alpha", false),
  agent(ids.outsider, "Horizon", "rearAdmiral", ids.beta, "beta"),
  agent(ids.betaCaptain, "Scout", "captain", ids.beta, "beta"),
  agent(ids.retiredCaptain, "Relay", "captain", ids.alpha, "alpha", false),
  agent(ids.demotedCaptain, "Beacon", "rearAdmiral", ids.alpha, "alpha"),
];

const projectRows = [
  {
    id: ids.project,
    organisationId: ids.organisation,
    key: "NAV",
    name: "Navigation",
    leadId: ids.owner,
    createdByUserId: ids.owner,
    defaultStateId: ids.projectState,
  },
];

const stateRows = [
  {
    id: ids.projectState,
    organisationId: ids.organisation,
    projectId: ids.project,
    name: "Todo",
    type: "unstarted" as const,
    position: 1,
    isDefault: true,
  },
];

const designChoices = {
  recommendedOptionId: "pilot",
  options: [
    { id: "pilot", label: "Use the pilot route" },
    { id: "all", label: "Use every route" },
  ],
  designApproval: {
    issueId: id(60),
    documentId: id(61),
    documentRevision: 2,
    documentReference: "design.md",
    revisionNotes: "Adds the cache",
  },
};

const decisionRow = (
  decisionId: string,
  identifier: string,
  status: "accepted" | "rejected",
  choices: typeof designChoices | null = null,
): typeof sqlite.decisions.$inferInsert => ({
  id: decisionId,
  organisationId: ids.organisation,
  identifier,
  projectId: ids.project,
  recordedById: ids.owner,
  ...decisionTextValues({ title: `Decision ${identifier}`, decision: "Choose the route." }),
  decidedOn: "2026-12-01",
  status,
  choices,
  madeByType: "human",
});

const decisionRows: (typeof sqlite.decisions.$inferInsert)[] = [
  decisionRow(ids.newest, "D-00001-NAV", "accepted", designChoices),
  decisionRow(ids.tieLow, "D-00002-NAV", "accepted"),
  decisionRow(ids.tieHigh, "D-00003-NAV", "rejected"),
  decisionRow(ids.oldest, "D-00004-NAV", "rejected"),
  decisionRow(ids.delivered, "D-00005-NAV", "accepted"),
  decisionRow(ids.rearRecorded, "D-00006-NAV", "accepted"),
  decisionRow(ids.betaOutcome, "D-00007-NAV", "accepted"),
  decisionRow(ids.retiredOutcome, "D-00008-NAV", "accepted"),
  decisionRow(ids.demotedOutcome, "D-00009-NAV", "accepted"),
];

const outcomeRow = (
  decisionId: string,
  fleetId: string,
  recordedById: string,
  recordedByRank: "captain" | "rearAdmiral",
  status: "accepted" | "rejected",
  createdAt: Date,
  deliveredAt: Date | null = null,
): typeof sqlite.decisionOutcomes.$inferInsert => ({
  organisationId: ids.organisation,
  decisionId,
  fleetId,
  recordedById,
  recordedByRank,
  status,
  createdAt,
  deliveredAt,
});

const outcomeRows: (typeof sqlite.decisionOutcomes.$inferInsert)[] = [
  outcomeRow(ids.newest, ids.alpha, ids.captain, "captain", "accepted", at(3)),
  outcomeRow(ids.tieLow, ids.alpha, ids.captain, "captain", "accepted", at(2)),
  outcomeRow(ids.tieHigh, ids.alpha, ids.captain, "captain", "rejected", at(2)),
  outcomeRow(ids.oldest, ids.alpha, ids.captain, "captain", "rejected", at(1)),
  outcomeRow(ids.delivered, ids.alpha, ids.captain, "captain", "accepted", at(5), at(0)),
  outcomeRow(ids.rearRecorded, ids.alpha, ids.dispatcher, "rearAdmiral", "accepted", at(6)),
  outcomeRow(ids.betaOutcome, ids.beta, ids.betaCaptain, "captain", "accepted", at(7)),
  outcomeRow(ids.retiredOutcome, ids.alpha, ids.retiredCaptain, "captain", "accepted", at(8)),
  outcomeRow(ids.demotedOutcome, ids.alpha, ids.demotedCaptain, "captain", "accepted", at(9)),
];

/** The pending captain outcomes in the alpha fleet, newest first, then by decision ID. */
const pending: readonly [Item, Item, Item, Item] = [
  {
    id: ids.newest,
    identifier: "D-00001-NAV",
    recordedByUserId: ids.captain,
    version: 1,
    status: "accepted",
    createdAt: at(3).toISOString(),
    hasAnswerNotes: false,
    designDocument: "design.md",
    designRevision: 2,
    revisionNotes: "Adds the cache",
  },
  {
    id: ids.tieHigh,
    identifier: "D-00003-NAV",
    recordedByUserId: ids.captain,
    version: 1,
    status: "rejected",
    createdAt: at(2).toISOString(),
    hasAnswerNotes: false,
  },
  {
    id: ids.tieLow,
    identifier: "D-00002-NAV",
    recordedByUserId: ids.captain,
    version: 1,
    status: "accepted",
    createdAt: at(2).toISOString(),
    hasAnswerNotes: false,
  },
  {
    id: ids.oldest,
    identifier: "D-00004-NAV",
    recordedByUserId: ids.captain,
    version: 1,
    status: "rejected",
    createdAt: at(1).toISOString(),
    hasAnswerNotes: false,
  },
];

const seedSqlite = (db: SqliteDatabase) =>
  Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values(organisationRows);
    yield* db.insert(sqlite.fleets).values(fleetRows);
    yield* db.insert(sqlite.users).values(userRows);
    yield* db.insert(sqlite.projects).values(projectRows);
    yield* db
      .insert(sqlite.states)
      .values(stateRows.map((state) => ({ ...state, ...workflowStateNameValues(state) })));
    yield* db.insert(sqlite.decisions).values(decisionRows);
    yield* db.insert(sqlite.decisionOutcomes).values(outcomeRows);
  });

const seedPostgres = (db: PgDb) =>
  Effect.gen(function* () {
    yield* db.insert(postgres.organisations).values(organisationRows);
    yield* db.insert(postgres.fleets).values(fleetRows);
    yield* db.insert(postgres.users).values(userRows);
    yield* db.insert(postgres.projects).values(projectRows);
    yield* db.insert(postgres.states).values(stateRows);
    yield* db.insert(postgres.decisions).values(decisionRows);
    yield* db.insert(postgres.decisionOutcomes).values(outcomeRows);
  });

function sqliteBackend(db: SqliteDatabase): Backend {
  const selected = {
    backend: "sqlite" as const,
    ...sqliteIssueActivity(db, () => Effect.void),
  };
  return {
    member: (userId) =>
      Effect.gen(function* () {
        const [row] = yield* db.select().from(sqlite.users).where(eq(sqlite.users.id, userId));
        return { ...row!, source: "rest" as const };
      }),
    list: (member, fleetId, query) =>
      listDecisionOutcomes(member, fleetId, query).pipe(
        Effect.provideService(SelectedDatabase, selected),
      ),
    acknowledge: (member, fleetId, outcomeId) =>
      acknowledgeDecisionOutcome(member, fleetId, outcomeId).pipe(
        Effect.provideService(SelectedDatabase, selected),
      ),
    deliveredAt: (outcomeId) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .select({ deliveredAt: sqlite.decisionOutcomes.deliveredAt })
          .from(sqlite.decisionOutcomes)
          .where(eq(sqlite.decisionOutcomes.decisionId, outcomeId));
        return row!.deliveredAt;
      }),
  };
}

function postgresBackend(db: PgDb): Backend {
  return {
    member: (userId) =>
      Effect.gen(function* () {
        const [row] = yield* db.select().from(postgres.users).where(eq(postgres.users.id, userId));
        return { ...row!, source: "rest" as const };
      }),
    list: (member, fleetId, query) =>
      listDecisionOutcomes(member, fleetId, query).pipe(
        Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
      ),
    acknowledge: (member, fleetId, outcomeId) =>
      acknowledgeDecisionOutcome(member, fleetId, outcomeId).pipe(
        Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
      ),
    deliveredAt: (outcomeId) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .select({ deliveredAt: postgres.decisionOutcomes.deliveredAt })
          .from(postgres.decisionOutcomes)
          .where(eq(postgres.decisionOutcomes.decisionId, outcomeId));
        return row!.deliveredAt;
      }),
  };
}

const sqliteHarness: Harness = (use) =>
  withSqlite((db) => seedSqlite(db).pipe(Effect.andThen(use(sqliteBackend(db)))));

const postgresHarness: Harness = (use) =>
  withPostgres((db) => seedPostgres(db).pipe(Effect.andThen(use(postgresBackend(db)))));

async function withPostgres<A, E>(use: (db: PgDb) => Effect.Effect<A, E, Scope.Scope>): Promise<A> {
  const fixture = await isolatedDatabase("decision_outcomes_store");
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

/** The same cursor position with its UUID in upper case, which the API also accepts. */
function uppercaseIdCursor(cursor: string) {
  const [time, outcome] = Buffer.from(cursor, "base64").toString("utf8").split("|");
  return encodeCursor(time!, outcome!.toUpperCase());
}

function contract(harness: Harness) {
  test("lists the captain's pending outcomes for the rear admiral's fleet, newest first", async () =>
    harness((backend) =>
      Effect.gen(function* () {
        const dispatcher = yield* backend.member(ids.dispatcher);
        expect(yield* backend.list(dispatcher, ids.alpha, {})).toEqual({
          items: pending,
          nextCursor: null,
        });
      }),
    ));

  test("pages through pending outcomes with cursors that resume after the last item", async () =>
    harness((backend) =>
      Effect.gen(function* () {
        const dispatcher = yield* backend.member(ids.dispatcher);
        const first = yield* backend.list(dispatcher, ids.alpha, { limit: 1 });
        expect(first.items).toEqual([pending[0]]);
        const second = yield* backend.list(dispatcher, ids.alpha, {
          limit: 1,
          cursor: first.nextCursor!,
        });
        expect(second.items).toEqual([pending[1]]);
        const third = yield* backend.list(dispatcher, ids.alpha, {
          limit: 1,
          cursor: second.nextCursor!,
        });
        expect(third.items).toEqual([pending[2]]);
        const last = yield* backend.list(dispatcher, ids.alpha, {
          limit: 1,
          cursor: third.nextCursor!,
        });
        expect(last).toEqual({ items: [pending[3]], nextCursor: null });
      }),
    ));

  test("rejects a malformed cursor with 400", async () =>
    harness((backend) =>
      Effect.gen(function* () {
        const dispatcher = yield* backend.member(ids.dispatcher);
        const failure = yield* Effect.flip(
          backend.list(dispatcher, ids.alpha, { cursor: "not-a-cursor" }),
        );
        expect(failure).toMatchObject({ status: 400 });
      }),
    ));

  test("refuses other identities and fleets with 403 and delivers nothing", async () =>
    harness((backend) =>
      Effect.gen(function* () {
        for (const userId of [ids.owner, ids.captain, ids.inactiveDispatcher, ids.outsider]) {
          const member = yield* backend.member(userId);
          expect(yield* Effect.flip(backend.list(member, ids.alpha, {}))).toMatchObject({
            status: 403,
          });
          expect(
            yield* Effect.flip(backend.acknowledge(member, ids.alpha, ids.newest)),
          ).toMatchObject({ status: 403 });
        }
        expect(yield* backend.deliveredAt(ids.newest)).toBeNull();
      }),
    ));

  test("acknowledging a pending outcome removes it from the pending list", async () =>
    harness((backend) =>
      Effect.gen(function* () {
        const dispatcher = yield* backend.member(ids.dispatcher);
        const before = Date.now();
        yield* backend.acknowledge(dispatcher, ids.alpha, ids.newest);
        const after = Date.now();
        const delivered = yield* backend.deliveredAt(ids.newest);
        expect(delivered!.getTime()).toBeGreaterThanOrEqual(before - 1000);
        expect(delivered!.getTime()).toBeLessThanOrEqual(after + 1000);
        expect((yield* backend.list(dispatcher, ids.alpha, {})).items).toEqual(pending.slice(1));
      }),
    ));

  test("keeps the first delivery time when an outcome is acknowledged again", async () =>
    harness((backend) =>
      Effect.gen(function* () {
        const dispatcher = yield* backend.member(ids.dispatcher);
        yield* backend.acknowledge(dispatcher, ids.alpha, ids.newest);
        const delivered = yield* backend.deliveredAt(ids.newest);
        yield* Effect.promise(() => Bun.sleep(20));
        yield* backend.acknowledge(dispatcher, ids.alpha, ids.newest);
        expect(yield* backend.deliveredAt(ids.newest)).toEqual(delivered);
        yield* backend.acknowledge(dispatcher, ids.alpha, ids.delivered);
        expect(yield* backend.deliveredAt(ids.delivered)).toEqual(at(0));
      }),
    ));

  test("answers 404 for outcomes that are not captain-recorded, not in this fleet, or unknown", async () =>
    harness((backend) =>
      Effect.gen(function* () {
        const dispatcher = yield* backend.member(ids.dispatcher);
        for (const outcomeId of [ids.rearRecorded, ids.betaOutcome, ids.unknown]) {
          expect(
            yield* Effect.flip(backend.acknowledge(dispatcher, ids.alpha, outcomeId)),
          ).toMatchObject({ status: 404 });
        }
        expect(yield* backend.deliveredAt(ids.rearRecorded)).toBeNull();
        expect(yield* backend.deliveredAt(ids.betaOutcome)).toBeNull();
      }),
    ));

  test("preserves exact fleet permission checks but accepts uppercase cursor and outcome IDs", async () =>
    harness((backend) =>
      Effect.gen(function* () {
        const dispatcher = yield* backend.member(ids.dispatcher);
        const uppercaseFleet = ids.alpha.toUpperCase();
        expect(yield* Effect.flip(backend.list(dispatcher, uppercaseFleet, {}))).toMatchObject({
          status: 403,
        });
        expect(
          yield* Effect.flip(backend.acknowledge(dispatcher, uppercaseFleet, ids.newest)),
        ).toMatchObject({ status: 403 });
        expect(yield* backend.deliveredAt(ids.newest)).toBeNull();
        const first = yield* backend.list(dispatcher, ids.alpha, { limit: 2 });
        expect(first.items).toEqual(pending.slice(0, 2));
        const second = yield* backend.list(dispatcher, ids.alpha, {
          limit: 2,
          cursor: uppercaseIdCursor(first.nextCursor!),
        });
        expect(second.items).toEqual(pending.slice(2));
        yield* backend.acknowledge(dispatcher, ids.alpha, ids.newest.toUpperCase());
        expect(yield* backend.deliveredAt(ids.newest)).toBeInstanceOf(Date);
      }),
    ));
}

describe("SQLite decision outcome answer notes", () => {
  test("projects the selected option and whether there are answer notes", async () => {
    const notesChoices: (typeof sqlite.decisions.$inferInsert)["choices"] = {
      recommendedOptionId: "pilot",
      options: [
        { id: "pilot", label: "Use the pilot route" },
        { id: "all", label: "Use every route", notes: "required" },
      ],
    };
    await withSqlite((db) =>
      seedSqlite(db).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            yield* db.insert(sqlite.decisions).values({
              ...decisionRow(id(70), "D-00010-NAV", "accepted"),
              choices: notesChoices,
              selectedOptionId: "all",
              answerNotes: "Keep the cache.",
            });
            yield* db
              .insert(sqlite.decisionOutcomes)
              .values(outcomeRow(id(70), ids.alpha, ids.captain, "captain", "accepted", at(10)));
            const backend = sqliteBackend(db);
            const dispatcher = yield* backend.member(ids.dispatcher);
            const page = yield* backend.list(dispatcher, ids.alpha, {});
            expect(page.items[0]).toMatchObject({
              identifier: "D-00010-NAV",
              selectedOptionId: "all",
              hasAnswerNotes: true,
            });
            expect(page.items[0]).not.toHaveProperty("answerNotes");
            expect(page.items[1]).toMatchObject({
              identifier: "D-00001-NAV",
              hasAnswerNotes: false,
            });
            expect(page.items[1]).not.toHaveProperty("selectedOptionId");
            expect(page.items[1]).not.toHaveProperty("answerNotes");
          }),
        ),
      ),
    );
  });
});

type AccessMode = "organisation" | "scoped";

const scopeIds = {
  initiative: id(80),
  otherInitiative: id(81),
  other: id(82),
  otherState: id(83),
  otherIssue: id(84),
  otherDocument: id(85),
  otherOutcome: id(86),
  redacted: id(87),
};

const approvalChoices = (issueId: string, documentId: string) => ({
  recommendedOptionId: "pilot",
  options: [
    { id: "pilot", label: "Use the pilot route" },
    { id: "all", label: "Use every route" },
  ],
  designApproval: {
    issueId,
    documentId,
    documentRevision: 2,
    documentReference: "design.md",
    revisionNotes: "Adds the cache",
  },
});

// The NAV project sits on the initiative the dispatcher may hold; OTH sits on one it never holds.
const scopeInitiativeRows = [
  {
    id: scopeIds.initiative,
    organisationId: ids.organisation,
    name: "Navigation",
    ownerId: ids.owner,
  },
  {
    id: scopeIds.otherInitiative,
    organisationId: ids.organisation,
    name: "Other",
    ownerId: ids.owner,
  },
];
const scopeMembership = {
  organisationId: ids.organisation,
  initiativeId: scopeIds.initiative,
  userId: ids.dispatcher,
  role: "contributor" as const,
};
const scopeProjectRow = {
  id: scopeIds.other,
  organisationId: ids.organisation,
  key: "OTH",
  name: "Other",
  leadId: ids.owner,
  createdByUserId: ids.owner,
  defaultStateId: scopeIds.otherState,
  initiativeId: scopeIds.otherInitiative,
};
const scopeStateRow = {
  id: scopeIds.otherState,
  organisationId: ids.organisation,
  projectId: scopeIds.other,
  name: "Todo",
  type: "unstarted" as const,
  position: 1,
  isDefault: true,
};
const scopeIssueRows = [
  {
    id: id(60),
    organisationId: ids.organisation,
    projectId: ids.project,
    number: 1,
    identifier: "NAV-1",
    title: "Route trial",
    summary: "Choose the route",
    stateId: ids.projectState,
    createdById: ids.owner,
  },
  {
    id: scopeIds.otherIssue,
    organisationId: ids.organisation,
    projectId: scopeIds.other,
    number: 1,
    identifier: "OTH-1",
    title: "Other trial",
    summary: "Choose the site",
    stateId: scopeIds.otherState,
    createdById: ids.owner,
  },
];
const scopeDocumentRows = [
  {
    id: id(61),
    organisationId: ids.organisation,
    issueId: id(60),
    originalProjectId: ids.project,
    reference: "NAV-DOC-1",
    type: "design" as const,
    authorId: ids.owner,
  },
  {
    id: scopeIds.otherDocument,
    organisationId: ids.organisation,
    issueId: scopeIds.otherIssue,
    originalProjectId: scopeIds.other,
    reference: "OTH-DOC-1",
    type: "design" as const,
    authorId: ids.owner,
  },
];
const scopeOtherDecision = {
  ...decisionRow(scopeIds.otherOutcome, "D-00040-OTH", "accepted"),
  projectId: scopeIds.other,
};
const scopeOtherOutcome = outcomeRow(
  scopeIds.otherOutcome,
  ids.alpha,
  ids.captain,
  "captain",
  "accepted",
  at(40),
);
// A NAV decision whose approval document sits in OTH, so the dispatcher cannot read its answer.
const redactedDecision = {
  ...decisionRow(scopeIds.redacted, "D-00050-NAV", "accepted"),
  choices: approvalChoices(scopeIds.otherIssue, scopeIds.otherDocument),
  selectedOptionId: "all",
  answerNotes: "Keep the cache.",
};
const redactedOutcome = outcomeRow(
  scopeIds.redacted,
  ids.alpha,
  ids.captain,
  "captain",
  "accepted",
  at(50),
);

/** The backend writes a scope test needs beyond the shared seed. */
type ScopeBackend = Backend & {
  readonly demote: (userId: string) => Effect.Effect<void, unknown>;
  readonly addRedacted: () => Effect.Effect<void, unknown>;
};

type ScopeHarness = (
  mode: AccessMode,
  dispatcherAccess: boolean,
  use: (backend: ScopeBackend) => Effect.Effect<void, unknown>,
) => Promise<void>;

function scopeFixtureSqlite(db: SqliteDatabase, mode: AccessMode, dispatcherAccess: boolean) {
  return Effect.gen(function* () {
    yield* db
      .update(sqlite.organisations)
      .set({ initiativeAccessMode: mode })
      .where(eq(sqlite.organisations.id, ids.organisation));
    yield* db.insert(sqlite.initiatives).values(scopeInitiativeRows);
    yield* db
      .update(sqlite.projects)
      .set({ initiativeId: scopeIds.initiative })
      .where(eq(sqlite.projects.id, ids.project));
    if (dispatcherAccess) yield* db.insert(sqlite.initiativeMemberships).values(scopeMembership);
    yield* db.insert(sqlite.projects).values(scopeProjectRow);
    yield* db
      .insert(sqlite.states)
      .values({ ...scopeStateRow, ...workflowStateNameValues(scopeStateRow) });
    yield* db
      .insert(sqlite.issues)
      .values(scopeIssueRows.map((row) => ({ ...row, ...issueTextValues(row) })));
    yield* insertIssueDocumentsSqlite(db, scopeDocumentRows);
    yield* db.insert(sqlite.decisions).values(scopeOtherDecision);
    yield* db.insert(sqlite.decisionOutcomes).values(scopeOtherOutcome);
  });
}

function scopeFixturePostgres(db: PgDb, mode: AccessMode, dispatcherAccess: boolean) {
  return Effect.gen(function* () {
    yield* db
      .update(postgres.organisations)
      .set({ initiativeAccessMode: mode })
      .where(eq(postgres.organisations.id, ids.organisation));
    yield* db.insert(postgres.initiatives).values(scopeInitiativeRows);
    yield* db
      .update(postgres.projects)
      .set({ initiativeId: scopeIds.initiative })
      .where(eq(postgres.projects.id, ids.project));
    if (dispatcherAccess) yield* db.insert(postgres.initiativeMemberships).values(scopeMembership);
    yield* db.insert(postgres.projects).values(scopeProjectRow);
    yield* db.insert(postgres.states).values(scopeStateRow);
    yield* db.insert(postgres.issues).values(scopeIssueRows);
    yield* insertIssueDocumentsPostgres(db, scopeDocumentRows);
    yield* db.insert(postgres.decisions).values(scopeOtherDecision);
    yield* db.insert(postgres.decisionOutcomes).values(scopeOtherOutcome);
  });
}

const sqliteScope: ScopeHarness = (mode, dispatcherAccess, use) =>
  withSqlite((db) =>
    seedSqlite(db).pipe(
      Effect.andThen(scopeFixtureSqlite(db, mode, dispatcherAccess)),
      Effect.andThen(
        use({
          ...sqliteBackend(db),
          demote: (userId) =>
            db
              .update(sqlite.users)
              .set({ agentRank: "captain" })
              .where(eq(sqlite.users.id, userId))
              .pipe(Effect.asVoid),
          addRedacted: () =>
            Effect.gen(function* () {
              yield* db.insert(sqlite.decisions).values(redactedDecision);
              yield* db.insert(sqlite.decisionOutcomes).values(redactedOutcome);
            }),
        }),
      ),
    ),
  );

const postgresScope: ScopeHarness = (mode, dispatcherAccess, use) =>
  withPostgres((db) =>
    seedPostgres(db).pipe(
      Effect.andThen(scopeFixturePostgres(db, mode, dispatcherAccess)),
      Effect.andThen(
        use({
          ...postgresBackend(db),
          demote: (userId) =>
            db
              .update(postgres.users)
              .set({ agentRank: "captain" })
              .where(eq(postgres.users.id, userId))
              .pipe(Effect.asVoid),
          addRedacted: () =>
            Effect.gen(function* () {
              yield* db.insert(postgres.decisions).values(redactedDecision);
              yield* db.insert(postgres.decisionOutcomes).values(redactedOutcome);
            }),
        }),
      ),
    ),
  );

function scopeContract(harness: ScopeHarness) {
  test("lists only readable projects' outcomes, and applies the limit after the scope", async () =>
    harness("scoped", true, (backend) =>
      Effect.gen(function* () {
        const dispatcher = yield* backend.member(ids.dispatcher);
        expect(yield* backend.list(dispatcher, ids.alpha, {})).toEqual({
          items: pending,
          nextCursor: null,
        });
        const first = yield* backend.list(dispatcher, ids.alpha, { limit: 1 });
        expect(first.items).toEqual([pending[0]]);
        expect(first.nextCursor).toBeString();
      }),
    ));

  test("keeps every project's outcomes in organisation mode", async () =>
    harness("organisation", true, (backend) =>
      Effect.gen(function* () {
        const dispatcher = yield* backend.member(ids.dispatcher);
        const page = yield* backend.list(dispatcher, ids.alpha, {});
        expect(page.items[0]!.id).toBe(scopeIds.otherOutcome);
        expect(page.items.map(({ id }) => id)).toContain(ids.newest);
      }),
    ));

  test("refuses a rear admiral waiting for initiative access, and delivers nothing", async () =>
    harness("scoped", false, (backend) =>
      Effect.gen(function* () {
        const dispatcher = yield* backend.member(ids.dispatcher);
        expect(yield* Effect.flip(backend.list(dispatcher, ids.alpha, {}))).toMatchObject({
          status: 403,
        });
        expect(
          yield* Effect.flip(backend.acknowledge(dispatcher, ids.alpha, ids.newest)),
        ).toMatchObject({ status: 404 });
        expect(yield* backend.deliveredAt(ids.newest)).toBeNull();
      }),
    ));

  test("acknowledges only outcomes in projects the caller can read", async () =>
    harness("scoped", true, (backend) =>
      Effect.gen(function* () {
        const dispatcher = yield* backend.member(ids.dispatcher);
        expect(
          yield* Effect.flip(backend.acknowledge(dispatcher, ids.alpha, scopeIds.otherOutcome)),
        ).toMatchObject({ status: 404 });
        expect(yield* backend.deliveredAt(scopeIds.otherOutcome)).toBeNull();
        yield* backend.acknowledge(dispatcher, ids.alpha, ids.newest);
        expect(yield* backend.deliveredAt(ids.newest)).toBeInstanceOf(Date);
      }),
    ));

  test("decides scoped acknowledgement from the database's current role", async () =>
    harness("scoped", true, (backend) =>
      Effect.gen(function* () {
        const snapshot = yield* backend.member(ids.dispatcher);
        yield* backend.demote(ids.dispatcher);
        expect(
          yield* Effect.flip(backend.acknowledge(snapshot, ids.alpha, ids.newest)),
        ).toMatchObject({ status: 403 });
        expect(yield* backend.deliveredAt(ids.newest)).toBeNull();
      }),
    ));

  test("keeps organisation-mode acknowledgement on the caller's snapshot", async () =>
    harness("organisation", true, (backend) =>
      Effect.gen(function* () {
        const snapshot = yield* backend.member(ids.dispatcher);
        yield* backend.demote(ids.dispatcher);
        yield* backend.acknowledge(snapshot, ids.alpha, ids.newest);
        expect(yield* backend.deliveredAt(ids.newest)).toBeInstanceOf(Date);
      }),
    ));

  test("hides approval answers and targets the caller cannot read in scoped mode", async () => {
    await harness("scoped", true, (backend) =>
      Effect.gen(function* () {
        yield* backend.addRedacted();
        const dispatcher = yield* backend.member(ids.dispatcher);
        const page = yield* backend.list(dispatcher, ids.alpha, {});
        expect(page.items[0]).toEqual({
          id: scopeIds.redacted,
          identifier: "D-00050-NAV",
          recordedByUserId: ids.captain,
          version: 1,
          status: "accepted",
          createdAt: at(50).toISOString(),
          hasAnswerNotes: false,
        });
      }),
    );
    await harness("organisation", true, (backend) =>
      Effect.gen(function* () {
        yield* backend.addRedacted();
        const dispatcher = yield* backend.member(ids.dispatcher);
        const page = yield* backend.list(dispatcher, ids.alpha, {});
        expect(page.items[0]).toMatchObject({
          id: scopeIds.redacted,
          selectedOptionId: "all",
          hasAnswerNotes: true,
          designDocument: "design.md",
          designRevision: 2,
          revisionNotes: "Adds the cache",
        });
        expect(page.items[0]).not.toHaveProperty("answerNotes");
      }),
    );
  });
}

describe("SQLite decision outcome scope", () => {
  scopeContract(sqliteScope);
});

describe.skipIf(!testDatabase)("PostgreSQL decision outcome scope", () => {
  scopeContract(postgresScope);
});

describe("SQLite decision outcome store", () => {
  contract(sqliteHarness);
});

describe.skipIf(!testDatabase)("PostgreSQL decision outcome store", () => {
  contract(postgresHarness);

  test(
    "keeps microsecond order for outcomes that share a millisecond",
    async () =>
      withPostgres((db) =>
        seedPostgres(db).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              yield* db
                .update(postgres.decisionOutcomes)
                .set({ createdAt: sql`timestamptz '2026-12-01 09:00:02.000002+00'` })
                .where(eq(postgres.decisionOutcomes.decisionId, ids.tieHigh));
              yield* db
                .update(postgres.decisionOutcomes)
                .set({ createdAt: sql`timestamptz '2026-12-01 09:00:02.000001+00'` })
                .where(eq(postgres.decisionOutcomes.decisionId, ids.tieLow));
              const backend = postgresBackend(db);
              const dispatcher = yield* backend.member(ids.dispatcher);
              const first = yield* backend.list(dispatcher, ids.alpha, { limit: 1 });
              const second = yield* backend.list(dispatcher, ids.alpha, {
                limit: 1,
                cursor: first.nextCursor!,
              });
              const third = yield* backend.list(dispatcher, ids.alpha, {
                limit: 1,
                cursor: second.nextCursor!,
              });
              const fourth = yield* backend.list(dispatcher, ids.alpha, {
                limit: 1,
                cursor: third.nextCursor!,
              });
              expect([first, second, third, fourth].map((page) => page.items[0]?.id)).toEqual([
                ids.newest,
                ids.tieHigh,
                ids.tieLow,
                ids.oldest,
              ]);
              expect(fourth.nextCursor).toBeNull();
            }),
          ),
        ),
      ),
    20000,
  );
});
