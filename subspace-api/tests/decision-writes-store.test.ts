import { insertIssueDocumentsPostgres, insertIssueDocumentsSqlite } from "./issue-document-fixture";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import { describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { Effect, type Scope } from "effect";
import {
  changeDecision,
  createDecision,
  queueDocumentApproval,
  StatusChange,
  supersedePendingApprovals,
} from "../src/decisions";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import type { SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import * as postgres from "../src/schema";
import type { DecisionDto } from "../src/stores/decision-reads/contract";
import { getDecisionPostgres } from "../src/stores/decision-reads/postgres";
import { getDecisionSqlite } from "../src/stores/decision-reads/sqlite";
import { decisionWritesPostgres } from "../src/stores/decision-writes/postgres";
import type { DecisionWriteStore } from "../src/stores/decision-writes/contract";
import {
  type CallerAnswerRoute,
  type DecisionChange,
  type DecisionChangeArgs,
  changeDecisionWith,
} from "../src/stores/decision-writes/policy";
import {
  createDecisionWith,
  type NewDecisionInput,
  queueDocumentApprovalWith,
} from "../src/stores/decision-writes/creation";
import { decisionWritesSqlite } from "../src/stores/decision-writes/sqlite";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];
type Document = {
  readonly id: string;
  readonly issueId: string;
  readonly reference: string;
  readonly type: string;
  readonly currentRevision: number;
};
type Revision = {
  readonly number: number;
  readonly changedFields: readonly string[];
};
type Outcome = {
  readonly status: string;
  readonly recordedByRank: string;
  readonly fleetId: string;
};
type Counts = {
  readonly decisions: number;
  readonly revisions: number;
  readonly audits: number;
  readonly activities: number;
  readonly outcomes: number;
  readonly nextNumber: number;
};
type Backend = {
  readonly member: (userId: string, source?: "rest" | "mcp") => Effect.Effect<Member, unknown>;
  readonly create: (member: Member, input: NewDecisionInput) => Effect.Effect<DecisionDto, unknown>;
  /** Answers through Decisions, as the REST API does, unless the route is given. */
  readonly change: (
    member: Member,
    reference: string,
    input: DecisionChange,
    route?: CallerAnswerRoute,
  ) => Effect.Effect<DecisionDto, unknown>;
  readonly queue: (
    member: Member,
    projectId: string,
    document: Document,
  ) => Effect.Effect<DecisionDto, unknown>;
  readonly supersedePending: (
    member: Member,
    projectId: string,
    issueIds: readonly string[],
  ) => Effect.Effect<void, unknown>;
  /** Makes the write, then fails, so the transaction must roll back everything it wrote. */
  readonly failAfter: {
    readonly create: (member: Member, input: NewDecisionInput) => Effect.Effect<never, unknown>;
    readonly change: (
      member: Member,
      reference: string,
      input: DecisionChange,
    ) => Effect.Effect<never, unknown>;
    readonly queue: (
      member: Member,
      projectId: string,
      document: Document,
    ) => Effect.Effect<never, unknown>;
  };
  readonly decision: (reference: string) => Effect.Effect<DecisionDto, unknown>;
  readonly writeReads: (
    member: Member,
    id: string,
  ) => Effect.Effect<
    {
      readonly id: string | undefined;
      readonly links: readonly string[];
    },
    unknown
  >;
  readonly revisions: (decisionId: string) => Effect.Effect<readonly Revision[], unknown>;
  readonly snapshots: (decisionId: string) => Effect.Effect<readonly unknown[], unknown>;
  readonly statusAudits: (
    decisionId: string,
  ) => Effect.Effect<readonly Record<string, unknown>[], unknown>;
  readonly outcomes: (decisionId: string) => Effect.Effect<readonly Outcome[], unknown>;
  readonly counts: () => Effect.Effect<Counts, unknown>;
  readonly scopeProjectsForLead: () => Effect.Effect<void, unknown>;
  readonly movePrimaryIssueToOtherProject: () => Effect.Effect<void, unknown>;
  readonly markLegacyProposal: (decisionId: string) => Effect.Effect<void, unknown>;
  readonly setActive: (userId: string, active: boolean) => Effect.Effect<void, unknown>;
  readonly setRevision: (documentId: string, revision: number) => Effect.Effect<void, unknown>;
};
const throughDecisions = { channel: "decisions" } as const;
/** A status change goes with its route; an edit goes alone. */
const routed = (
  input: DecisionChange,
  route: CallerAnswerRoute = throughDecisions,
): DecisionChangeArgs => ("status" in input ? [input, route] : [input]);
type Harness = (
  use: (backend: Backend, published: string[]) => Effect.Effect<void, unknown>,
) => Promise<void>;

function writeReads(store: DecisionWriteStore, reference: string) {
  return Effect.gen(function* () {
    const row = yield* store.decision(reference, ids.nav.toUpperCase());
    const links = yield* store.linkedIssueIds(reference);
    return { id: row?.decision.id, links };
  });
}

const id = (n: number) =>
  `00000000-0000-4000-8000-${(0xd00000 + n).toString(16).padStart(12, "0")}`;
const at = (second: number) => new Date(Date.UTC(2026, 11, 1, 9, 0, second));
const forced = "Forced after the decision writes.";

const ids = {
  org: id(1),
  foreignOrg: id(2),
  owner: id(10),
  ada: id(11),
  former: id(12),
  foreignAdmin: id(13),
  captain: id(20),
  rearAdmiral: id(21),
  crew: id(22),
  alpha: id(40),
  nav: id(50),
  arc: id(51),
  old: id(52),
  foreignProject: id(53),
  navState: id(60),
  arcState: id(61),
  oldState: id(62),
  foreignState: id(63),
  issueOne: id(70),
  issueTwo: id(71),
  arcIssue: id(72),
  foreignIssue: id(73),
  navInitiative: id(74),
  arcInitiative: id(75),
  designDoc: id(80),
  specDoc: id(81),
  commentLive: id(90),
  commentDeleted: id(91),
  unknown: id(99),
};

const scopedInitiatives = [
  { id: ids.navInitiative, organisationId: ids.org, ownerId: ids.ada, name: "Navigation" },
  { id: ids.arcInitiative, organisationId: ids.org, ownerId: ids.owner, name: "Archive" },
];

const organisationRows = [
  { id: ids.org, provider: "dev" as const, externalId: "decision-writes-store" },
  { id: ids.foreignOrg, provider: "dev" as const, externalId: "decision-writes-foreign" },
];

const fleetRows = [{ id: ids.alpha, organisationId: ids.org, slug: "alpha", name: "Alpha" }];

const agent = (
  userId: string,
  displayName: string,
  agentRank: "rearAdmiral" | "captain" | "crew",
) => ({
  id: userId,
  organisationId: ids.org,
  subject: `${displayName.toLowerCase()}@example.com`,
  ...agentNameValues({ name: displayName }),
  agentRank,
  agentFleet: "alpha",
  agentFleetId: ids.alpha,
  agentModel: "example-model",
  agentIrcNick: displayName,
  username: displayName,
  registeredById: ids.owner,
});

const userRows = [
  {
    id: ids.owner,
    organisationId: ids.org,
    subject: "owner@example.com",
    displayName: "Owner",
    role: "admin" as const,
  },
  { id: ids.ada, organisationId: ids.org, subject: "ada@example.com", displayName: "Ada" },
  {
    id: ids.former,
    organisationId: ids.org,
    subject: "former@example.com",
    displayName: "Former",
    active: false,
  },
  agent(ids.captain, "Pioneer", "captain"),
  agent(ids.rearAdmiral, "Pelican", "rearAdmiral"),
  agent(ids.crew, "Ember", "crew"),
  {
    id: ids.foreignAdmin,
    organisationId: ids.foreignOrg,
    subject: "foreign@example.com",
    displayName: "Foreign",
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
  {
    id: ids.arc,
    organisationId: ids.org,
    key: "ARC",
    name: "Archive",
    leadId: ids.owner,
    createdByUserId: ids.owner,
    defaultStateId: ids.arcState,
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
    organisationId: ids.foreignOrg,
    key: "FOR",
    name: "Foreign",
    leadId: ids.foreignAdmin,
    createdByUserId: ids.foreignAdmin,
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
    id: ids.arcState,
    organisationId: ids.org,
    projectId: ids.arc,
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
    organisationId: ids.foreignOrg,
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
    ownerId: ids.owner,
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
    ownerId: ids.owner,
  },
  {
    id: ids.arcIssue,
    organisationId: ids.org,
    projectId: ids.arc,
    number: 1,
    identifier: "ARC-1",
    title: "Archive page",
    summary: "Old pages",
    stateId: ids.arcState,
    createdById: ids.owner,
    ownerId: ids.owner,
  },
  {
    id: ids.foreignIssue,
    organisationId: ids.foreignOrg,
    projectId: ids.foreignProject,
    number: 1,
    identifier: "FOR-1",
    title: "Foreign issue",
    summary: "Private",
    stateId: ids.foreignState,
    createdById: ids.foreignAdmin,
  },
];

const documentRows = [
  {
    id: ids.designDoc,
    organisationId: ids.org,
    issueId: ids.issueOne,
    originalProjectId: ids.nav,
    reference: "NAV-DOC-1",
    type: "design" as const,
    authorId: ids.owner,
  },
  {
    id: ids.specDoc,
    organisationId: ids.org,
    issueId: ids.issueTwo,
    originalProjectId: ids.nav,
    reference: "NAV-DOC-2",
    type: "spec" as const,
    authorId: ids.owner,
  },
];

const commentRows = [
  {
    id: ids.commentLive,
    organisationId: ids.org,
    issueId: ids.issueOne,
    authorId: ids.ada,
    body: "The login route is settled.",
  },
  {
    id: ids.commentDeleted,
    organisationId: ids.org,
    issueId: ids.issueOne,
    authorId: ids.ada,
    body: "Withdrawn.",
    deletedAt: at(1),
  },
];

const designDocument: Document = {
  id: ids.designDoc,
  issueId: ids.issueOne,
  reference: "NAV-DOC-1",
  type: "design",
  currentRevision: 1,
};

const proposal = (patch: Partial<NewDecisionInput> = {}): NewDecisionInput => ({
  projectId: ids.nav,
  title: "Use the kiosk route",
  decidedOn: "2026-12-01",
  decision: "Keep the kiosk open late.",
  ...patch,
});

const choicesProposal = proposal({
  title: "Pick a route",
  choices: {
    recommendedOptionId: "pilot",
    options: [
      { id: "pilot", label: "Pilot" },
      { id: "all", label: "All routes" },
    ],
  },
});

const notesProposal = proposal({
  title: "Pick a notes route",
  choices: {
    recommendedOptionId: "pilot",
    options: [
      { id: "pilot", label: "Pilot", notes: "optional" },
      { id: "all", label: "All routes", notes: "required" },
      { id: "later", label: "Later" },
    ],
  },
});

function seedSqlite(db: SqliteDatabase) {
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values(organisationRows);
    yield* db.insert(sqlite.fleets).values(fleetRows);
    yield* db.insert(sqlite.users).values(userRows);
    yield* db.insert(sqlite.projects).values(projectRows);
    yield* db
      .insert(sqlite.states)
      .values(stateRows.map((state) => ({ ...state, ...workflowStateNameValues(state) })));
    yield* db
      .insert(sqlite.issues)
      .values(issueRows.map((row) => ({ ...row, ...issueTextValues(row) })));
    yield* insertIssueDocumentsSqlite(db, documentRows);
    yield* db.insert(sqlite.comments).values(commentRows);
  });
}

function seedPostgres(db: PgDb) {
  return Effect.gen(function* () {
    yield* db.insert(postgres.organisations).values(organisationRows);
    yield* db.insert(postgres.fleets).values(fleetRows);
    yield* db.insert(postgres.users).values(userRows);
    yield* db.insert(postgres.projects).values(projectRows);
    yield* db.insert(postgres.states).values(stateRows);
    yield* db.insert(postgres.issues).values(issueRows);
    yield* insertIssueDocumentsPostgres(db, documentRows);
    yield* db.insert(postgres.comments).values(commentRows);
  });
}

function sqliteBackend(db: SqliteDatabase, published: string[]): Backend {
  const publish = (payload: string) =>
    Effect.sync(() => {
      published.push(payload);
    });
  const activity = sqliteIssueActivity(db, publish);
  const forcedError = () => new Error(forced);
  const load = (userId: string, source: "rest" | "mcp") =>
    db
      .select()
      .from(sqlite.users)
      .where(eq(sqlite.users.id, userId))
      .pipe(Effect.map(([row]) => ({ ...row!, source, relayedCrew: null })));
  const selected = { backend: "sqlite" as const, ...activity };
  return {
    member: (userId, source = "rest") => load(userId, source),
    create: (member, input) =>
      createDecision(member, input).pipe(Effect.provideService(SelectedDatabase, selected)),
    change: (member, reference, input, route) =>
      changeDecision(member, reference, ...routed(input, route)).pipe(
        Effect.provideService(SelectedDatabase, selected),
      ),
    queue: (member, projectId, document) =>
      queueDocumentApproval(member, projectId, document).pipe(
        Effect.provideService(SelectedDatabase, selected),
      ),
    supersedePending: (member, projectId, issueIds) =>
      supersedePendingApprovals(member, projectId, issueIds).pipe(
        Effect.provideService(SelectedDatabase, selected),
      ),
    failAfter: {
      create: (member, input) =>
        activity.withIssueActivity((tx, append) =>
          createDecisionWith(
            decisionWritesSqlite(tx, member, append, activity.publishAfterCommit),
            member,
            input,
          ).pipe(Effect.andThen(Effect.fail(forcedError()))),
        ),
      change: (member, reference, input) =>
        activity.withIssueActivity((tx, append) =>
          changeDecisionWith(
            decisionWritesSqlite(tx, member, append, activity.publishAfterCommit),
            member,
            reference,
            ...routed(input),
          ).pipe(Effect.andThen(Effect.fail(forcedError()))),
        ),
      queue: (member, projectId, document) =>
        activity.withIssueActivity((tx, append) =>
          queueDocumentApprovalWith(
            decisionWritesSqlite(tx, member, append, activity.publishAfterCommit),
            member,
            projectId,
            document,
          ).pipe(Effect.andThen(Effect.fail(forcedError()))),
        ),
    },
    decision: (reference) =>
      Effect.flatMap(load(ids.owner, "rest"), (member) => getDecisionSqlite(db, member, reference)),
    writeReads: (member, id) =>
      activity.withIssueActivity((tx, append) =>
        writeReads(decisionWritesSqlite(tx, member, append, activity.publishAfterCommit), id),
      ),
    revisions: (decisionId) =>
      db
        .select()
        .from(sqlite.decisionRevisions)
        .where(eq(sqlite.decisionRevisions.decisionId, decisionId))
        .orderBy(sqlite.decisionRevisions.number)
        .pipe(
          Effect.map((rows) =>
            rows.map((row) => ({ number: row.number, changedFields: row.changedFields })),
          ),
        ),
    snapshots: (decisionId) =>
      db
        .select({ snapshot: sqlite.decisionRevisions.snapshot })
        .from(sqlite.decisionRevisions)
        .where(eq(sqlite.decisionRevisions.decisionId, decisionId))
        .orderBy(sqlite.decisionRevisions.number)
        .pipe(Effect.map((rows) => rows.map((row) => row.snapshot))),
    statusAudits: (decisionId) =>
      db
        .select({ changes: sqlite.auditLogs.changes })
        .from(sqlite.auditLogs)
        .where(
          and(
            eq(sqlite.auditLogs.entityId, decisionId),
            eq(sqlite.auditLogs.action, "decisionStatusChanged"),
          ),
        )
        .pipe(Effect.map((rows) => rows.map((row) => row.changes))),
    outcomes: (decisionId) =>
      db
        .select({
          status: sqlite.decisionOutcomes.status,
          recordedByRank: sqlite.decisionOutcomes.recordedByRank,
          fleetId: sqlite.decisionOutcomes.fleetId,
        })
        .from(sqlite.decisionOutcomes)
        .where(eq(sqlite.decisionOutcomes.decisionId, decisionId)),
    counts: () =>
      Effect.all({
        decisions: db
          .select({ n: sql<number>`count(*)` })
          .from(sqlite.decisions)
          .pipe(Effect.map(([r]) => r!.n)),
        revisions: db
          .select({ n: sql<number>`count(*)` })
          .from(sqlite.decisionRevisions)
          .pipe(Effect.map(([r]) => r!.n)),
        audits: db
          .select({ n: sql<number>`count(*)` })
          .from(sqlite.auditLogs)
          .where(eq(sqlite.auditLogs.entityType, "Decision"))
          .pipe(Effect.map(([r]) => r!.n)),
        activities: db
          .select({ n: sql<number>`count(*)` })
          .from(sqlite.issueActivity)
          .where(sql`${sqlite.issueActivity.kind} like 'decision.%'`)
          .pipe(Effect.map(([r]) => r!.n)),
        outcomes: db
          .select({ n: sql<number>`count(*)` })
          .from(sqlite.decisionOutcomes)
          .pipe(Effect.map(([r]) => r!.n)),
        nextNumber: db
          .select({ n: sqlite.projects.nextDecisionNumber })
          .from(sqlite.projects)
          .where(eq(sqlite.projects.id, ids.nav))
          .pipe(Effect.map(([r]) => r!.n)),
      }),
    scopeProjectsForLead: () =>
      Effect.gen(function* () {
        yield* db.insert(sqlite.initiatives).values(scopedInitiatives);
        yield* db
          .update(sqlite.projects)
          .set({ initiativeId: ids.navInitiative, leadId: ids.ada })
          .where(eq(sqlite.projects.id, ids.nav));
        yield* db
          .update(sqlite.projects)
          .set({ initiativeId: ids.arcInitiative })
          .where(eq(sqlite.projects.id, ids.arc));
        yield* db
          .update(sqlite.organisations)
          .set({ initiativeAccessMode: "scoped" })
          .where(eq(sqlite.organisations.id, ids.org));
      }),
    movePrimaryIssueToOtherProject: () =>
      db
        .update(sqlite.issues)
        .set({ projectId: ids.arc, stateId: ids.arcState, identifier: "ARC-2", number: 2 })
        .where(eq(sqlite.issues.id, ids.issueOne))
        .pipe(Effect.asVoid),
    markLegacyProposal: (decisionId) =>
      db
        .update(sqlite.decisions)
        .set({ humanResponseRequired: false })
        .where(eq(sqlite.decisions.id, decisionId))
        .pipe(Effect.asVoid),
    setActive: (userId, active) =>
      db
        .update(sqlite.users)
        .set({ active })
        .where(eq(sqlite.users.id, userId))
        .pipe(Effect.asVoid),
    setRevision: (documentId, revision) =>
      db
        .update(sqlite.documents)
        .set({ revisionNumber: revision, version: revision })
        .where(eq(sqlite.documents.id, documentId))
        .pipe(Effect.asVoid),
  };
}

function postgresBackend(db: PgDb): Backend {
  const load = (userId: string, source: "rest" | "mcp") =>
    db
      .select()
      .from(postgres.users)
      .where(eq(postgres.users.id, userId))
      .pipe(Effect.map(([row]) => ({ ...row!, source, relayedCrew: null })));
  const forcedError = () => new Error(forced);
  const count = (query: Effect.Effect<readonly { n: number }[], unknown>) =>
    query.pipe(Effect.map(([row]) => row!.n));
  const selected = { backend: "postgres" as const, db };
  return {
    member: (userId, source = "rest") => load(userId, source),
    create: (member, input) =>
      createDecision(member, input).pipe(Effect.provideService(SelectedDatabase, selected)),
    change: (member, reference, input, route) =>
      changeDecision(member, reference, ...routed(input, route)).pipe(
        Effect.provideService(SelectedDatabase, selected),
      ),
    queue: (member, projectId, document) =>
      queueDocumentApproval(member, projectId, document).pipe(
        Effect.provideService(SelectedDatabase, selected),
      ),
    supersedePending: (member, projectId, issueIds) =>
      supersedePendingApprovals(member, projectId, issueIds).pipe(
        Effect.provideService(SelectedDatabase, selected),
      ),
    failAfter: {
      create: (member, input) =>
        db.transaction((tx) =>
          createDecisionWith(decisionWritesPostgres(tx, member), member, input).pipe(
            Effect.andThen(Effect.fail(forcedError())),
          ),
        ),
      change: (member, reference, input) =>
        db.transaction((tx) =>
          changeDecisionWith(
            decisionWritesPostgres(tx, member),
            member,
            reference,
            ...routed(input),
          ).pipe(Effect.andThen(Effect.fail(forcedError()))),
        ),
      queue: (member, projectId, document) =>
        db.transaction((tx) =>
          queueDocumentApprovalWith(
            decisionWritesPostgres(tx, member),
            member,
            projectId,
            document,
          ).pipe(Effect.andThen(Effect.fail(forcedError()))),
        ),
    },
    decision: (reference) =>
      Effect.flatMap(load(ids.owner, "rest"), (member) =>
        getDecisionPostgres(db, member, reference),
      ),
    writeReads: (member, id) =>
      db.transaction((tx) => writeReads(decisionWritesPostgres(tx, member), id)),
    revisions: (decisionId) =>
      db
        .select()
        .from(postgres.decisionRevisions)
        .where(eq(postgres.decisionRevisions.decisionId, decisionId))
        .orderBy(postgres.decisionRevisions.number)
        .pipe(
          Effect.map((rows) =>
            rows.map((row) => ({ number: row.number, changedFields: row.changedFields })),
          ),
        ),
    snapshots: (decisionId) =>
      db
        .select({ snapshot: postgres.decisionRevisions.snapshot })
        .from(postgres.decisionRevisions)
        .where(eq(postgres.decisionRevisions.decisionId, decisionId))
        .orderBy(postgres.decisionRevisions.number)
        .pipe(Effect.map((rows) => rows.map((row) => row.snapshot))),
    statusAudits: (decisionId) =>
      db
        .select({ changes: postgres.auditLogs.changes })
        .from(postgres.auditLogs)
        .where(
          and(
            eq(postgres.auditLogs.entityId, decisionId),
            eq(postgres.auditLogs.action, "decisionStatusChanged"),
          ),
        )
        .pipe(Effect.map((rows) => rows.map((row) => row.changes))),
    outcomes: (decisionId) =>
      db
        .select({
          status: postgres.decisionOutcomes.status,
          recordedByRank: postgres.decisionOutcomes.recordedByRank,
          fleetId: postgres.decisionOutcomes.fleetId,
        })
        .from(postgres.decisionOutcomes)
        .where(eq(postgres.decisionOutcomes.decisionId, decisionId)),
    counts: () =>
      Effect.all({
        decisions: count(db.select({ n: sql<number>`count(*)::int` }).from(postgres.decisions)),
        revisions: count(
          db.select({ n: sql<number>`count(*)::int` }).from(postgres.decisionRevisions),
        ),
        audits: count(
          db
            .select({ n: sql<number>`count(*)::int` })
            .from(postgres.auditLogs)
            .where(eq(postgres.auditLogs.entityType, "Decision")),
        ),
        activities: count(
          db
            .select({ n: sql<number>`count(*)::int` })
            .from(postgres.issueActivity)
            .where(sql`${postgres.issueActivity.kind} like 'decision.%'`),
        ),
        outcomes: count(
          db.select({ n: sql<number>`count(*)::int` }).from(postgres.decisionOutcomes),
        ),
        nextNumber: db
          .select({ n: postgres.projects.nextDecisionNumber })
          .from(postgres.projects)
          .where(eq(postgres.projects.id, ids.nav))
          .pipe(Effect.map(([r]) => r!.n)),
      }),
    scopeProjectsForLead: () =>
      Effect.gen(function* () {
        yield* db.insert(postgres.initiatives).values(scopedInitiatives);
        yield* db
          .update(postgres.projects)
          .set({ initiativeId: ids.navInitiative, leadId: ids.ada })
          .where(eq(postgres.projects.id, ids.nav));
        yield* db
          .update(postgres.projects)
          .set({ initiativeId: ids.arcInitiative })
          .where(eq(postgres.projects.id, ids.arc));
        yield* db
          .update(postgres.organisations)
          .set({ initiativeAccessMode: "scoped" })
          .where(eq(postgres.organisations.id, ids.org));
      }),
    movePrimaryIssueToOtherProject: () =>
      db
        .update(postgres.issues)
        .set({ projectId: ids.arc, stateId: ids.arcState, identifier: "ARC-2", number: 2 })
        .where(eq(postgres.issues.id, ids.issueOne))
        .pipe(Effect.asVoid),
    markLegacyProposal: (decisionId) =>
      db
        .update(postgres.decisions)
        .set({ humanResponseRequired: false })
        .where(eq(postgres.decisions.id, decisionId))
        .pipe(Effect.asVoid),
    setActive: (userId, active) =>
      db
        .update(postgres.users)
        .set({ active })
        .where(eq(postgres.users.id, userId))
        .pipe(Effect.asVoid),
    setRevision: (documentId, revision) =>
      db
        .update(postgres.documents)
        .set({ revisionNumber: revision, version: revision })
        .where(eq(postgres.documents.id, documentId))
        .pipe(Effect.asVoid),
  };
}

const sqliteHarness: Harness = (use) =>
  withSqlite((db) => {
    const published: string[] = [];
    return seedSqlite(db).pipe(Effect.andThen(use(sqliteBackend(db, published), published)));
  });

async function withPostgres<A, E>(use: (db: PgDb) => Effect.Effect<A, E, Scope.Scope>): Promise<A> {
  const fixture = await isolatedDatabase("decision_writes_store");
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
  withPostgres((db) => seedPostgres(db).pipe(Effect.andThen(use(postgresBackend(db), []))));

function contract(harness: Harness) {
  test("stores an alternative as the answer without selecting a predefined option", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const captain = yield* b.member(ids.captain);
        const choice = yield* b.create(captain, notesProposal);
        expect(
          yield* Effect.flip(
            b.change(
              yield* b.member(ids.owner, "mcp"),
              choice.id,
              { status: "accepted", customAnswer: "Alternative", version: choice.version },
              { channel: "mcpAgent", onBehalf: { agentModel: "Fixture 1" } },
            ),
          ),
        ).toMatchObject({ status: 403 });
        yield* b.change(owner, choice.id, {
          status: "accepted",
          customAnswer: "  Combine both routes  ",
          version: choice.version,
        });
        expect(yield* b.decision(choice.id)).toMatchObject({
          status: "accepted",
          selectedOptionId: null,
          customAnswer: "Combine both routes",
        });
      }),
    ));

  test("write lookups share canonical decision references and ordered issue links", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const created = yield* b.create(
          owner,
          proposal({ issueIds: [ids.issueTwo, ids.issueOne] }),
        );
        expect(yield* b.writeReads(owner, created.id.toUpperCase())).toEqual({
          id: created.id,
          links: [ids.issueOne, ids.issueTwo],
        });
      }),
    ));

  test("logs a proposal with its counter, revision, audit and activity", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const created = yield* b.create(
          owner,
          proposal({ issueIds: [ids.issueOne, ids.issueTwo] }),
        );
        expect(created).toMatchObject({
          identifier: "D-00001-NAV",
          status: "proposed",
          version: 1,
          revisionNumber: 1,
          madeBy: { userId: ids.owner, kind: "human" },
          issues: { count: 2 },
        });
        expect(yield* b.revisions(created.id)).toEqual([{ number: 1, changedFields: ["created"] }]);
        expect(yield* b.counts()).toEqual({
          decisions: 1,
          revisions: 1,
          audits: 1,
          activities: 2,
          outcomes: 0,
          nextNumber: 2,
        });
      }),
    ));

  test("refuses a stale version and records each accepted edit once", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const created = yield* b.create(owner, proposal({ issueIds: [ids.issueOne] }));
        expect(
          yield* Effect.flip(b.change(owner, created.id, { title: "Stale", version: 7 })),
        ).toMatchObject({ status: 409, detail: "The decision version is stale." });
        const edited = yield* b.change(owner, created.id, {
          title: "Use the kiosk route",
          version: 1,
        });
        expect(edited).toMatchObject({
          version: 2,
          revisionNumber: 2,
          title: "Use the kiosk route",
        });
        expect(
          yield* Effect.flip(b.change(owner, created.id, { title: "Again", version: 1 })),
        ).toMatchObject({ status: 409 });
        expect(yield* b.revisions(created.id)).toEqual([
          { number: 1, changedFields: ["created"] },
          { number: 2, changedFields: ["title"] },
        ]);
        expect((yield* b.decision(created.id)).title).toBe("Use the kiosk route");
      }),
    ));

  test("applies the provenance rules to the human or agent who made a decision", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const captain = yield* b.member(ids.captain);
        const crew = yield* b.member(ids.crew);
        expect(
          yield* Effect.flip(b.create(owner, proposal({ madeByType: "agent" }))),
        ).toMatchObject({ status: 403 });
        expect(
          yield* Effect.flip(b.create(captain, proposal({ madeByUserId: ids.owner }))),
        ).toMatchObject({
          status: 400,
          detail: "Do not supply madeByUserId for an agent decision; the server resolves it.",
        });
        expect(
          yield* Effect.flip(b.create(crew, proposal({ madeByAgentRank: "crew" }))),
        ).toMatchObject({ status: 403 });
        expect(
          yield* Effect.flip(
            b.create(
              captain,
              proposal({
                madeByType: "agent",
                madeByAgentName: "Someone",
                madeByAgentRank: "captain",
                madeByAgentModel: "example-model",
              }),
            ),
          ),
        ).toMatchObject({
          status: 403,
          detail: "Use your own registered agent name and rank when recording your decision.",
        });
        expect(
          yield* Effect.flip(
            b.create(
              owner,
              proposal({
                madeByType: "human",
                madeByUserId: ids.captain,
                evidenceKind: "ircMessage",
                evidenceReference: "msg-1",
              }),
            ),
          ),
        ).toMatchObject({ status: 400, detail: "Choose an existing human user as the maker." });
        expect(
          yield* Effect.flip(
            b.create(
              owner,
              proposal({
                madeByType: "human",
                madeByUserId: ids.ada,
                madeByAgentName: "Pioneer",
                evidenceKind: "ircMessage",
                evidenceReference: "msg-1",
              }),
            ),
          ),
        ).toMatchObject({ status: 400, detail: "Remove agent provenance from a human decision." });
        expect(
          yield* Effect.flip(
            b.create(
              owner,
              proposal({
                madeByType: "human",
                madeByUserId: ids.ada,
                evidenceKind: "subspaceComment",
                evidenceReference: ids.commentDeleted,
              }),
            ),
          ),
        ).toMatchObject({
          status: 400,
          detail: "Use the ID of an undeleted comment written by the decision's human maker.",
        });
        const attributed = yield* b.create(
          owner,
          proposal({
            projectId: ids.nav.toUpperCase(),
            madeByType: "human",
            madeByUserId: ids.ada.toUpperCase(),
            evidenceKind: "subspaceComment",
            evidenceReference: ids.commentLive.toUpperCase(),
          }),
        );
        expect(attributed).toMatchObject({
          projectId: ids.nav,
          madeByType: "human",
          madeByUserId: ids.ada,
          madeBy: { userId: ids.ada, kind: "human" },
          recordedByUserId: ids.owner,
        });
      }),
    ));

  test("scopes projects, issues and decisions to the caller's organisation", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const captain = yield* b.member(ids.captain);
        const foreign = yield* b.member(ids.foreignAdmin);
        expect(
          yield* Effect.flip(b.create(captain, proposal({ projectId: ids.foreignProject }))),
        ).toMatchObject({ status: 404, detail: "Project not found." });
        expect(
          yield* Effect.flip(b.create(captain, proposal({ projectId: ids.old }))),
        ).toMatchObject({
          status: 409,
          type: "urn:subspace:problem:decision-project-archived",
          detail: "Unarchive the project before logging decisions.",
        });
        expect(
          yield* Effect.flip(b.create(owner, proposal({ issueIds: [ids.arcIssue] }))),
        ).toMatchObject({ status: 400, detail: "Decision issues must belong to its project." });
        expect(
          yield* Effect.flip(b.create(owner, proposal({ issueIds: [ids.foreignIssue] }))),
        ).toMatchObject({ status: 404, detail: "Issue not found." });
        const arcDecision = yield* b.create(
          owner,
          proposal({ projectId: ids.arc, status: "accepted" }),
        );
        expect(
          yield* Effect.flip(
            b.create(owner, proposal({ status: "accepted", supersedesId: arcDecision.id })),
          ),
        ).toMatchObject({
          status: 404,
          detail: "The decision to supersede was not found in this project.",
        });
        const navDecision = yield* b.create(owner, proposal());
        expect(
          yield* Effect.flip(b.change(foreign, navDecision.id, { title: "Foreign", version: 1 })),
        ).toMatchObject({ status: 404 });
        expect(
          yield* Effect.flip(b.change(owner, ids.unknown, { title: "Missing", version: 1 })),
        ).toMatchObject({ status: 404 });
      }),
    ));

  test("refuses a change from an agent who did not record the decision", () =>
    harness((b) =>
      Effect.gen(function* () {
        const captain = yield* b.member(ids.captain);
        const rearAdmiral = yield* b.member(ids.rearAdmiral);
        const recorded = yield* b.create(captain, proposal());
        expect(
          yield* Effect.flip(b.change(rearAdmiral, recorded.id, { title: "Taken", version: 1 })),
        ).toMatchObject({ status: 403, detail: "Agents can change decisions they recorded." });
        expect(
          yield* b.change(captain, recorded.id, { title: "Captain edit", version: 1 }),
        ).toMatchObject({ version: 2, title: "Captain edit" });
      }),
    ));

  test("replays a same-revision approval without a new decision or counter", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const captain = yield* b.member(ids.captain);
        const first = yield* b.queue(captain, ids.nav, designDocument);
        expect(first).toMatchObject({ identifier: "D-00001-NAV", status: "proposed" });
        const replay = yield* b.queue(captain, ids.nav, designDocument);
        expect(replay.id).toBe(first.id);
        expect(yield* b.counts()).toMatchObject({ decisions: 1, revisions: 1, nextNumber: 2 });
        expect(yield* Effect.flip(b.queue(owner, ids.nav, designDocument))).toMatchObject({
          status: 403,
          detail: "An agent must submit a document for human approval.",
        });
        expect(
          yield* Effect.flip(b.queue(captain, ids.nav, { ...designDocument, currentRevision: 2 })),
        ).toMatchObject({ status: 409 });
      }),
    ));

  test("supersedes the earlier approval when the document revision moves on", () =>
    harness((b) =>
      Effect.gen(function* () {
        const captain = yield* b.member(ids.captain);
        const first = yield* b.queue(captain, ids.nav, designDocument);
        yield* b.setRevision(ids.designDoc, 2);
        const second = yield* b.queue(captain, ids.nav, { ...designDocument, currentRevision: 2 });
        expect(second).toMatchObject({ identifier: "D-00002-NAV", status: "proposed" });
        expect(yield* b.decision(first.id)).toMatchObject({
          status: "superseded",
          supersededById: second.id,
        });
        expect(yield* b.revisions(first.id)).toEqual([
          { number: 1, changedFields: ["created"] },
          { number: 2, changedFields: ["status", "supersededById"] },
        ]);
      }),
    ));

  test("supersedes the pending approvals of issues being moved", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const captain = yield* b.member(ids.captain);
        const pending = yield* b.queue(captain, ids.nav, designDocument);
        yield* b.supersedePending(owner, ids.nav, [ids.issueOne]);
        expect(yield* b.decision(pending.id)).toMatchObject({
          status: "superseded",
          supersededById: null,
        });
        expect(yield* b.revisions(pending.id)).toEqual([
          { number: 1, changedFields: ["created"] },
          { number: 2, changedFields: ["status"] },
        ]);
      }),
    ));

  test("supersedes a current accepted decision and refuses other targets", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const original = yield* b.create(owner, proposal({ status: "accepted" }));
        const replacement = yield* b.create(
          owner,
          proposal({ status: "accepted", supersedesId: original.id }),
        );
        expect(replacement.supersedesId).toBe(original.id);
        expect(yield* b.decision(original.id)).toMatchObject({
          status: "superseded",
          supersededById: replacement.id,
        });
        expect(
          yield* Effect.flip(
            b.create(owner, proposal({ status: "accepted", supersedesId: original.id })),
          ),
        ).toMatchObject({
          status: 409,
          detail: "Choose a current accepted decision to supersede.",
        });
        const pending = yield* b.create(owner, proposal());
        expect(
          yield* Effect.flip(b.change(owner, pending.id, { supersedesId: pending.id, version: 1 })),
        ).toMatchObject({ status: 400, detail: "A decision cannot supersede itself." });
        expect(yield* b.revisions(original.id)).toEqual([
          { number: 1, changedFields: ["created"] },
          { number: 2, changedFields: ["status", "supersededById"] },
        ]);
      }),
    ));

  test("records an outcome only for a captain's or rear admiral's proposal decided by a person", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const captain = yield* b.member(ids.captain);
        const rearAdmiral = yield* b.member(ids.rearAdmiral);
        const crew = yield* b.member(ids.crew);
        const accepted = yield* b.create(captain, proposal({ title: "Captain route" }));
        yield* b.change(owner, accepted.id, { status: "accepted", version: accepted.version });
        expect(yield* b.outcomes(accepted.id)).toEqual([
          { status: "accepted", recordedByRank: "captain", fleetId: ids.alpha },
        ]);
        const rejected = yield* b.create(captain, proposal({ title: "Captain rejection" }));
        yield* b.change(owner, rejected.id, { status: "rejected", version: rejected.version });
        expect(yield* b.outcomes(rejected.id)).toEqual([
          { status: "rejected", recordedByRank: "captain", fleetId: ids.alpha },
        ]);
        const rear = yield* b.create(rearAdmiral, proposal({ title: "Rear route" }));
        yield* b.change(owner, rear.id, { status: "accepted", version: rear.version });
        expect(yield* b.outcomes(rear.id)).toEqual([
          { status: "accepted", recordedByRank: "rearAdmiral", fleetId: ids.alpha },
        ]);
        const human = yield* b.create(owner, proposal({ title: "Human route" }));
        yield* b.change(owner, human.id, { status: "accepted", version: human.version });
        const crewProposal = yield* b.create(crew, proposal({ title: "Crew route" }));
        yield* b.change(owner, crewProposal.id, {
          status: "accepted",
          version: crewProposal.version,
        });
        const createdAccepted = yield* b.create(
          captain,
          proposal({ title: "Born accepted", status: "accepted" }),
        );
        const retired = yield* b.create(captain, proposal({ title: "Retired route" }));
        yield* b.setActive(ids.captain, false);
        yield* b.change(owner, retired.id, { status: "accepted", version: retired.version });
        expect(yield* b.outcomes(human.id)).toEqual([]);
        expect(yield* b.outcomes(crewProposal.id)).toEqual([]);
        expect(yield* b.outcomes(createdAccepted.id)).toEqual([]);
        expect(yield* b.outcomes(retired.id)).toEqual([
          { status: "accepted", recordedByRank: "captain", fleetId: ids.alpha },
        ]);
        expect((yield* b.counts()).outcomes).toBe(4);
      }),
    ));

  test("resolves choices by a person at the current version and records the chosen option", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const captain = yield* b.member(ids.captain);
        const choice = yield* b.create(captain, choicesProposal);
        expect(choice).toMatchObject({ hasChoices: true, status: "proposed" });
        expect(
          yield* Effect.flip(
            b.change(captain, choice.id, {
              status: "accepted",
              selectedOptionId: "pilot",
              version: 1,
            }),
          ),
        ).toMatchObject({ status: 403, detail: "A person must resolve this decision." });
        expect(
          yield* Effect.flip(
            b.change(owner, choice.id, { status: "accepted", selectedOptionId: "all", version: 9 }),
          ),
        ).toMatchObject({ status: 409, detail: "The decision version is stale." });
        expect(
          yield* Effect.flip(
            b.change(owner, choice.id, { status: "accepted", selectedOptionId: "all" }),
          ),
        ).toMatchObject({ status: 409, detail: "Read the current decision before resolving it." });
        expect(
          yield* Effect.flip(b.change(owner, choice.id, { status: "accepted", version: 1 })),
        ).toMatchObject({ status: 400, detail: "Choose an option to accept this proposal." });
        const accepted = yield* b.change(owner, choice.id, {
          status: "accepted",
          selectedOptionId: "all",
          version: 1,
        });
        expect(accepted).toMatchObject({
          status: "accepted",
          selectedOptionId: "all",
          version: 2,
          madeBy: { userId: ids.owner, kind: "human" },
        });
        expect(yield* b.revisions(choice.id)).toEqual([
          { number: 1, changedFields: ["created"] },
          { number: 2, changedFields: ["status", "selectedOptionId", "madeBy"] },
        ]);
        const rejectedChoice = yield* b.create(captain, choicesProposal);
        expect(
          yield* Effect.flip(
            b.change(owner, rejectedChoice.id, {
              status: "rejected",
              selectedOptionId: "pilot",
              version: 1,
            }),
          ),
        ).toMatchObject({
          status: 400,
          detail: "Reject the proposal without selecting an option.",
        });
        expect(
          yield* b.change(owner, rejectedChoice.id, { status: "rejected", version: 1 }),
        ).toMatchObject({ status: "rejected" });
        expect(yield* b.outcomes(rejectedChoice.id)).toEqual([
          { status: "rejected", recordedByRank: "captain", fleetId: ids.alpha },
        ]);
      }),
    ));

  test("a person answers through their agent's MCP session under the same rules, a fleet agent does not", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner, "mcp");
        const captain = yield* b.member(ids.captain);
        const mcpCaptain = yield* b.member(ids.captain, "mcp");
        const forPerson = {
          channel: "mcpAgent",
          onBehalf: { agentModel: "Claude Opus 5.5" },
        } as const;
        const asItself = { channel: "mcpAgent" } as const;
        const choice = yield* b.create(captain, notesProposal);
        expect(
          yield* Effect.flip(
            b.change(
              mcpCaptain,
              choice.id,
              { status: "accepted", selectedOptionId: "pilot", version: 1 },
              asItself,
            ),
          ),
        ).toMatchObject({ status: 403, detail: "A person must resolve this decision." });
        expect(
          yield* Effect.flip(
            b.change(
              owner,
              choice.id,
              { status: "accepted", selectedOptionId: "all", version: 9 },
              forPerson,
            ),
          ),
        ).toMatchObject({
          status: 409,
          detail: "The decision version is stale.",
          currentVersion: 1,
        });
        expect(
          yield* Effect.flip(
            b.change(
              owner,
              choice.id,
              { status: "accepted", selectedOptionId: "all", version: 1 },
              forPerson,
            ),
          ),
        ).toMatchObject({ status: 400, detail: "Add notes for this option." });
        expect(yield* b.decision(choice.id)).toMatchObject({ status: "proposed", version: 1 });
        const accepted = yield* b.change(
          owner,
          choice.id,
          {
            status: "accepted",
            selectedOptionId: "all",
            answerNotes: "Run every route.",
            version: 1,
          },
          forPerson,
        );
        expect(accepted).toMatchObject({
          status: "accepted",
          selectedOptionId: "all",
          answerNotes: "Run every route.",
          acceptedByUserId: ids.owner,
          madeBy: { userId: ids.owner, kind: "human" },
          version: 2,
        });
        expect(
          yield* Effect.flip(
            b.change(owner, choice.id, { status: "rejected", version: 1 }, forPerson),
          ),
        ).toMatchObject({
          status: 409,
          detail: "The decision version is stale.",
          currentVersion: 2,
        });
        const plain = yield* b.create(captain, proposal({ title: "Keep the kiosk" }));
        expect(
          yield* Effect.flip(
            b.change(mcpCaptain, plain.id, { status: "accepted", version: 1 }, asItself),
          ),
        ).toMatchObject({ status: 403 });
        expect(
          yield* b.change(owner, plain.id, { status: "rejected", version: 1 }, forPerson),
        ).toMatchObject({ status: "rejected", rejectedByUserId: ids.owner });
      }),
    ));

  test("records each answer's channel, agent model and evidence with the outcome, revision and audit", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const ownerAgent = yield* b.member(ids.owner, "mcp");
        const captain = yield* b.member(ids.captain);
        const mcpCaptain = yield* b.member(ids.captain, "mcp");
        const none = { agentModel: null, evidenceKind: null, evidenceReference: null };
        const plain = (title: string) => b.create(captain, proposal({ title }));
        const answered = (decision: DecisionDto) =>
          b.decision(decision.id).pipe(Effect.map((current) => current.answerProvenance));

        const direct = yield* plain("Answer in Decisions");
        expect(direct.answerProvenance).toBeNull();
        expect(
          (yield* b.change(owner, direct.id, { status: "accepted", version: 1 })).answerProvenance,
        ).toEqual({ channel: "decisions", ...none, evidenceExcerpt: null });
        expect(yield* answered(direct)).toEqual({
          channel: "decisions",
          ...none,
          evidenceExcerpt: null,
        });

        const chat = yield* b.create(captain, { ...choicesProposal, chatAnswerWindowMinutes: 15 });
        yield* b.change(
          owner,
          chat.id,
          {
            status: "accepted",
            selectedOptionId: "pilot",
            chatAnswerSource: { kind: "ircMessage", reference: "msg-7" },
            version: 1,
          },
          { channel: "irc" },
        );
        expect(yield* answered(chat)).toEqual({ channel: "irc", ...none, evidenceExcerpt: null });

        const unstated = yield* plain("Answer through an agent without on-behalf details");
        expect(
          yield* Effect.flip(
            b.change(
              ownerAgent,
              unstated.id,
              { status: "rejected", version: 1 },
              { channel: "mcpAgent" },
            ),
          ),
        ).toMatchObject({
          status: 400,
          detail: "Answering for a person, put your model and version in onBehalf.agentModel.",
        });
        expect(yield* b.decision(unstated.id)).toMatchObject({
          status: "proposed",
          version: 1,
          answerProvenance: null,
        });

        const choice = yield* b.create(captain, choicesProposal);
        const throughAgent = {
          channel: "mcpAgent",
          onBehalf: {
            agentModel: "Claude Opus 5.5",
            evidenceKind: "agentConversation",
            evidenceReference: "  Session 2026-12-10  ",
            evidenceExcerpt: "  Go with all routes.  ",
          },
        } as const;
        expect(
          yield* Effect.flip(
            b.change(ownerAgent, choice.id, { status: "accepted", version: 1 }, throughAgent),
          ),
        ).toMatchObject({ status: 400, detail: "Choose an option to accept this proposal." });
        expect(yield* answered(choice)).toBeNull();
        const agentAnswer = yield* b.change(
          ownerAgent,
          choice.id,
          { status: "accepted", selectedOptionId: "all", version: 1 },
          throughAgent,
        );
        const recorded = {
          channel: "mcpAgent",
          agentModel: "Claude Opus 5.5",
          evidenceKind: "agentConversation",
          evidenceReference: "Session 2026-12-10",
          evidenceExcerpt: "Go with all routes.",
        } as const;
        expect(agentAnswer).toMatchObject({
          status: "accepted",
          selectedOptionId: "all",
          acceptedByUserId: ids.owner,
          madeBy: { userId: ids.owner, kind: "human" },
          answerProvenance: recorded,
        });
        expect(yield* answered(choice)).toEqual(recorded);
        const snapshots = (yield* b.snapshots(choice.id)) as { answerProvenance?: unknown }[];
        expect(snapshots.map((snapshot) => snapshot.answerProvenance)).toEqual([null, recorded]);
        expect(yield* b.statusAudits(choice.id)).toEqual([
          expect.objectContaining({ answerProvenance: recorded }),
        ]);
        expect(yield* b.revisions(choice.id)).toEqual([
          { number: 1, changedFields: ["created"] },
          { number: 2, changedFields: ["status", "selectedOptionId", "madeBy"] },
        ]);

        const card = yield* plain("Answer from the card");
        yield* b.change(
          ownerAgent,
          card.id,
          { status: "accepted", version: 1 },
          {
            channel: "mcpApp",
          },
        );
        expect(yield* answered(card)).toEqual({
          channel: "mcpApp",
          ...none,
          evidenceExcerpt: null,
        });

        const own = yield* plain("Settle the captain's own legacy proposal");
        yield* b.markLegacyProposal(own.id);
        expect(
          yield* Effect.flip(
            b.change(mcpCaptain, own.id, { status: "accepted", version: 1 }, throughAgent),
          ),
        ).toMatchObject({
          status: 400,
          detail: "A fleet agent answers as itself. Leave out on-behalf provenance.",
        });
        expect(yield* answered(own)).toBeNull();
        yield* b.change(
          mcpCaptain,
          own.id,
          { status: "accepted", version: 1 },
          {
            channel: "mcpAgent",
          },
        );
        expect(yield* answered(own)).toEqual({
          channel: "mcpAgent",
          ...none,
          agentModel: "example-model",
          evidenceExcerpt: null,
        });

        const edited = yield* plain("Edit before answering");
        yield* b.change(owner, edited.id, { title: "Edited before answering", version: 1 });
        expect(yield* answered(edited)).toBeNull();
        yield* b.change(owner, edited.id, {
          status: "withdrawn",
          withdrawalReason: "No longer needed.",
          version: 2,
        });
        expect(yield* answered(edited)).toBeNull();
      }),
    ));

  test("routes issue proposals to humans, records rejection comments and isolates withdrawal", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const ada = yield* b.member(ids.ada);
        const captain = yield* b.member(ids.captain);
        const rearAdmiral = yield* b.member(ids.rearAdmiral);
        const work = { ...choicesProposal, issueIds: [ids.issueOne] };
        const proposed = yield* b.create(captain, work);
        expect(proposed).toMatchObject({ assigneeId: owner.id, primaryIssueId: ids.issueOne });
        expect(
          yield* Effect.flip(b.change(ada, proposed.id, { status: "rejected", version: 1 })),
        ).toMatchObject({ status: 403 });
        const reassigned = yield* b.change(owner, proposed.id, { assigneeId: ada.id, version: 1 });
        expect(reassigned).toMatchObject({ assigneeId: ada.id, version: 2 });
        const opened = yield* b.change(ada, proposed.id, { assigneeId: null, version: 2 });
        expect(opened).toMatchObject({ assigneeId: null, version: 3 });
        const rejected = yield* b.change(ada, proposed.id, {
          status: "rejected",
          version: 3,
          answerNotes: "  Check the assumptions.  ",
        });
        expect(rejected).toMatchObject({
          answerNotes: "Check the assumptions.",
          status: "rejected",
        });
        const withdrawn = yield* b.create(captain, work);
        const withdrawal = {
          status: "withdrawn",
          version: 1,
          withdrawalReason: "Duplicate",
        } as const;
        expect(yield* Effect.flip(b.change(rearAdmiral, withdrawn.id, withdrawal))).toMatchObject({
          status: 403,
        });
        expect(yield* b.change(captain, withdrawn.id, withdrawal)).toMatchObject({
          status: "withdrawn",
          withdrawnByUserId: captain.id,
          withdrawalReason: "Duplicate",
          version: 2,
        });
        expect(
          yield* Effect.flip(
            b.change(owner, withdrawn.id, {
              status: "accepted",
              version: 1,
              selectedOptionId: "pilot",
            }),
          ),
        ).toMatchObject({ status: 409 });
        expect(yield* b.outcomes(withdrawn.id)).toEqual([]);
      }),
    ));

  test("linking work later routes an open agent proposal to the issue owner", () =>
    harness((b) =>
      Effect.gen(function* () {
        const captain = yield* b.member(ids.captain);
        const owner = yield* b.member(ids.owner);
        const other = yield* b.member(ids.ada);
        const open = yield* b.create(captain, proposal());
        const routed = yield* b.change(owner, open.id, {
          version: open.version,
          issueIds: [ids.issueOne],
        });
        expect(routed).toMatchObject({ assigneeId: owner.id, primaryIssueId: ids.issueOne });
        expect(
          yield* Effect.flip(
            b.change(other, open.id, { status: "accepted", version: routed.version }),
          ),
        ).toMatchObject({ status: 403 });
        expect(yield* Effect.flip(b.change(owner, open.id, { status: "accepted" }))).toMatchObject({
          status: 409,
        });
      }),
    ));

  test("linking work preserves a proposal’s selected human responder", () =>
    harness((b) =>
      Effect.gen(function* () {
        const captain = yield* b.member(ids.captain);
        const owner = yield* b.member(ids.owner);
        const chosen = yield* b.member(ids.ada);
        yield* b.setActive(ids.former, true);
        const contributor = yield* b.member(ids.former);
        const open = yield* b.create(captain, proposal());
        expect(
          yield* Effect.flip(
            b.change(contributor, open.id, {
              version: open.version,
              issueIds: [ids.issueOne],
            }),
          ),
        ).toMatchObject({ status: 403 });
        const assigned = yield* b.change(owner, open.id, {
          version: open.version,
          assigneeId: chosen.id,
        });
        expect(
          yield* Effect.flip(b.change(owner, open.id, { issueIds: [ids.issueOne] })),
        ).toMatchObject({ status: 409 });
        expect(
          yield* Effect.flip(
            b.change(contributor, open.id, {
              version: assigned.version,
              issueIds: [ids.issueOne],
              primaryIssueId: ids.issueOne,
            }),
          ),
        ).toMatchObject({ status: 403 });
        expect(
          yield* Effect.flip(
            b.change(owner, open.id, {
              version: assigned.version,
              issueIds: [ids.issueTwo],
              primaryIssueId: ids.issueOne,
            }),
          ),
        ).toMatchObject({ status: 400 });
        const linked = yield* b.change(owner, open.id, {
          version: assigned.version,
          issueIds: [ids.issueOne, ids.issueTwo],
          primaryIssueId: ids.issueOne,
        });
        expect(linked).toMatchObject({ assigneeId: chosen.id, primaryIssueId: ids.issueOne });
      }),
    ));

  test("a scoped project lead can replace a moved primary without dropping its hidden link", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const captain = yield* b.member(ids.captain);
        const proposalWithPrimary = yield* b.create(
          captain,
          proposal({
            issueIds: [ids.issueOne],
            primaryIssueId: ids.issueOne,
          }),
        );
        yield* b.movePrimaryIssueToOtherProject();
        yield* b.scopeProjectsForLead();
        const lead = yield* b.member(ids.ada);
        expect((yield* b.decision(proposalWithPrimary.id)).primaryIssueId).toBeNull();
        expect((yield* b.writeReads(lead, proposalWithPrimary.id)).links).toEqual([]);
        const updated = yield* b.change(lead, proposalWithPrimary.id, {
          version: proposalWithPrimary.version,
          issueIds: [ids.issueTwo],
          primaryIssueId: ids.issueTwo,
        });
        expect(updated).toMatchObject({ primaryIssueId: ids.issueTwo, assigneeId: owner.id });
        expect(updated.issues.items.map(({ id }) => id)).toEqual([ids.issueTwo]);
        const visibleToAdmin = yield* b.writeReads(owner, proposalWithPrimary.id);
        expect([...visibleToAdmin.links].sort()).toEqual([ids.issueOne, ids.issueTwo]);
      }),
    ));

  test("choosing a primary from existing links keeps the link list", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const decision = yield* b.create(
          owner,
          proposal({ issueIds: [ids.issueOne, ids.issueTwo] }),
        );
        const updated = yield* b.change(owner, decision.id, {
          version: decision.version,
          primaryIssueId: ids.issueTwo,
        });
        expect(updated.primaryIssueId).toBe(ids.issueTwo);
        expect(updated.issues.items.map(({ id }) => id).sort()).toEqual([
          ids.issueOne,
          ids.issueTwo,
        ]);
      }),
    ));

  test("link edits preserve legacy proposal answers", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const old = yield* b.create(owner, proposal({ issueIds: [ids.issueOne] }));
        yield* b.markLegacyProposal(old.id);
        const edited = yield* b.change(owner, old.id, { issueIds: [ids.issueOne] });
        yield* b.change(owner, old.id, { version: edited.version, issueIds: [ids.issueOne] });
        const accepted = yield* b.change(owner, old.id, { status: "accepted" });
        expect(accepted.status).toBe("accepted");
      }),
    ));

  test("opening an assigned proposal still requires the current version to answer", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const captain = yield* b.member(ids.captain);
        const proposalWithoutIssue = yield* b.create(captain, proposal());
        const assigned = yield* b.change(owner, proposalWithoutIssue.id, {
          assigneeId: owner.id,
          version: proposalWithoutIssue.version,
        });
        const opened = yield* b.change(owner, assigned.id, {
          assigneeId: null,
          version: assigned.version,
        });
        expect(
          yield* Effect.flip(b.change(owner, opened.id, { status: "accepted" })),
        ).toMatchObject({
          status: 409,
        });
        const linked = yield* b.change(owner, opened.id, {
          version: opened.version,
          issueIds: [ids.issueOne],
        });
        expect(linked).toMatchObject({ assigneeId: null, primaryIssueId: ids.issueOne });
        const accepted = yield* b.change(owner, linked.id, {
          status: "accepted",
          version: linked.version,
        });
        expect(accepted.status).toBe("accepted");
      }),
    ));

  test("withdrawal leaves the same document revision available for a fresh approval", () =>
    harness((b) =>
      Effect.gen(function* () {
        const captain = yield* b.member(ids.captain);
        const first = yield* b.queue(captain, ids.nav, designDocument);
        const withdrawn = yield* b.change(captain, first.id, {
          status: "withdrawn",
          version: first.version,
          withdrawalReason: "Withdraw the test approval.",
        });
        expect(withdrawn.status).toBe("withdrawn");
        expect((yield* b.decision(first.id)).withdrawalReason).toBe("Withdraw the test approval.");
        expect((yield* b.snapshots(first.id)).at(-1)).toMatchObject({
          withdrawalReason: "Withdraw the test approval.",
        });
        expect(yield* b.statusAudits(first.id)).toEqual([
          { before: "proposed", after: "withdrawn" },
        ]);
        expect(yield* b.outcomes(first.id)).toEqual([]);
        const second = yield* b.queue(captain, ids.nav, designDocument);
        expect(second.id).not.toBe(first.id);
        expect(second).toMatchObject({ status: "proposed", selectedOptionId: null });
      }),
    ));

  test("an answer and withdrawal at the same version cannot both commit", () =>
    harness((b) =>
      Effect.gen(function* () {
        const officer = yield* b.member(ids.captain);
        const person = yield* b.member(ids.owner);
        const proposed = yield* b.create(officer, choicesProposal);
        const results = yield* Effect.all(
          [
            Effect.result(
              b.change(officer, proposed.id, {
                status: "withdrawn",
                version: proposed.version,
                withdrawalReason: "No longer needed.",
              }),
            ),
            Effect.result(
              b.change(person, proposed.id, {
                status: "accepted",
                version: proposed.version,
                selectedOptionId: "pilot",
              }),
            ),
          ],
          { concurrency: "unbounded" },
        );
        expect(results.filter((result) => result._tag === "Success")).toHaveLength(1);
        const final = yield* b.decision(proposed.id);
        expect(final.version).toBe(proposed.version + 1);
        expect(yield* b.outcomes(proposed.id)).toHaveLength(final.status === "withdrawn" ? 0 : 1);
      }),
    ));

  test("trims answer notes onto the decision and its revision, and refuses misplaced ones", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const captain = yield* b.member(ids.captain);
        const answered = yield* b.create(captain, notesProposal);
        expect(
          yield* Effect.flip(
            b.change(owner, answered.id, {
              status: "accepted",
              selectedOptionId: "all",
              answerNotes: "  ",
              version: 1,
            }),
          ),
        ).toMatchObject({ status: 400, detail: "Add notes for this option." });
        expect(
          yield* Effect.flip(
            b.change(owner, answered.id, {
              status: "accepted",
              selectedOptionId: "pilot",
              answerNotes: "Chat notes.",
              chatAnswerSource: { kind: "ircMessage", reference: "msg-1" },
              version: 1,
            }),
          ),
        ).toMatchObject({ status: 400, detail: "This answer doesn't take notes." });
        const accepted = yield* b.change(owner, answered.id, {
          status: "accepted",
          selectedOptionId: "all",
          answerNotes: "  Keep **literal** text.  ",
          version: 1,
        });
        expect(accepted).toMatchObject({
          status: "accepted",
          selectedOptionId: "all",
          answerNotes: "Keep **literal** text.",
        });
        expect(yield* b.decision(answered.id)).toMatchObject({
          answerNotes: "Keep **literal** text.",
        });
        expect(yield* b.revisions(answered.id)).toEqual([
          { number: 1, changedFields: ["created"] },
          { number: 2, changedFields: ["status", "selectedOptionId", "answerNotes", "madeBy"] },
        ]);
      }),
    ));

  test("drops blank optional notes and leaves them out of the revision's changed fields", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const captain = yield* b.member(ids.captain);
        const answered = yield* b.create(captain, notesProposal);
        expect(
          yield* b.change(owner, answered.id, {
            status: "accepted",
            selectedOptionId: "pilot",
            answerNotes: "   ",
            version: 1,
          }),
        ).toMatchObject({ selectedOptionId: "pilot", answerNotes: null });
        expect(yield* b.revisions(answered.id)).toEqual([
          { number: 1, changedFields: ["created"] },
          { number: 2, changedFields: ["status", "selectedOptionId", "madeBy"] },
        ]);
      }),
    ));

  test("rolls back every related write when a later step fails", () =>
    harness((b) =>
      Effect.gen(function* () {
        const owner = yield* b.member(ids.owner);
        const captain = yield* b.member(ids.captain);
        const pending = yield* b.create(captain, proposal({ issueIds: [ids.issueOne] }));
        const before = yield* b.counts();
        expect(
          yield* Effect.flip(
            b.failAfter.change(owner, pending.id, { status: "accepted", version: pending.version }),
          ),
        ).toMatchObject({ message: forced });
        expect(yield* b.decision(pending.id)).toMatchObject({ status: "proposed", version: 1 });
        expect(yield* b.outcomes(pending.id)).toEqual([]);
        expect(yield* b.counts()).toEqual(before);
        expect(
          yield* Effect.flip(b.failAfter.create(owner, proposal({ issueIds: [ids.issueTwo] }))),
        ).toMatchObject({ message: forced });
        expect(yield* b.counts()).toEqual(before);
        expect(
          yield* Effect.flip(b.failAfter.queue(captain, ids.nav, designDocument)),
        ).toMatchObject({ message: forced });
        expect(yield* b.counts()).toEqual(before);
      }),
    ));
}

// A status change must come with the route its answer came by: without one it does not compile.
const statusChangeNeedsRoute = (member: Member, change: typeof StatusChange.Type) =>
  // @ts-expect-error A status change is not an edit, so it needs its route.
  changeDecision(member, "D-00001-EXA", change);
void statusChangeNeedsRoute;

describe("SQLite decision writes", () => {
  contract(sqliteHarness);
});

describe.skipIf(!testDatabase)("PostgreSQL decision writes", () => {
  contract(postgresHarness);
});

describe("SQLite decision write events", () => {
  test("publishes the logged decision and each linked issue once after commit", async () => {
    const published: string[] = [];
    await withSqlite((db) =>
      seedSqlite(db).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const b = sqliteBackend(db, published);
            const owner = yield* b.member(ids.owner);
            const decision = yield* b.create(
              owner,
              proposal({ issueIds: [ids.issueOne, ids.issueTwo] }),
            );
            expect(published.map((payload) => JSON.parse(payload))).toMatchObject([
              {
                decisionId: decision.id,
                identifier: decision.identifier,
                action: "decision.logged",
              },
              { identifier: "NAV-1", action: "decisionLogged" },
              { identifier: "NAV-2", action: "decisionLogged" },
            ]);
          }),
        ),
      ),
    );
  });

  test("publishes nothing for a replayed approval, a refused change or a rolled back write", async () => {
    const published: string[] = [];
    await withSqlite((db) =>
      seedSqlite(db).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const b = sqliteBackend(db, published);
            const owner = yield* b.member(ids.owner);
            const captain = yield* b.member(ids.captain);
            const first = yield* b.queue(captain, ids.nav, designDocument);
            expect(published.map((payload) => JSON.parse(payload))).toMatchObject([
              { decisionId: first.id, action: "decision.logged" },
              { identifier: "NAV-1", action: "decisionLogged" },
            ]);
            yield* b.queue(captain, ids.nav, designDocument);
            expect(
              yield* Effect.flip(b.change(owner, first.id, { title: "Stale", version: 9 })),
            ).toMatchObject({
              status: 409,
            });
            expect(
              yield* Effect.flip(b.failAfter.create(owner, proposal({ issueIds: [ids.issueTwo] }))),
            ).toMatchObject({ message: forced });
            expect(published).toHaveLength(2);
          }),
        ),
      ),
    );
  });

  test("publishes each status change once per decision and linked issue and keeps the foreign keys intact", async () => {
    const published: string[] = [];
    await withSqlite((db) =>
      seedSqlite(db).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const b = sqliteBackend(db, published);
            const owner = yield* b.member(ids.owner);
            const captain = yield* b.member(ids.captain);
            const proposed = yield* b.create(
              captain,
              proposal({ issueIds: [ids.issueOne, ids.issueTwo], primaryIssueId: ids.issueOne }),
            );
            yield* b.change(owner, proposed.id, { status: "accepted", version: proposed.version });
            expect(published).toHaveLength(6);
            expect(published.slice(3).map((payload) => JSON.parse(payload))).toMatchObject([
              { decisionId: proposed.id, action: "decision.statusChanged" },
              { identifier: "NAV-1", action: "issueUpdated" },
              { identifier: "NAV-2", action: "issueUpdated" },
            ]);
            expect(yield* db.$client<{ readonly table: string }>`PRAGMA foreign_key_check`).toEqual(
              [],
            );
          }),
        ),
      ),
    );
  });
});
