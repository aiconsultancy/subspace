import { insertIssueDocumentsPostgres, insertIssueDocumentsSqlite } from "./issue-document-fixture";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { onBackend, SelectedDatabase, type SelectedDatabaseValue } from "../src/db/selected";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import { decisionTextValues } from "../src/db/sqlite-decision-text";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { approveDocument, requestDesignChanges } from "../src/decision-constants";
import { changeDecisionAnswer } from "../src/decisions";
import { listRevisionApprovalEvidence, revisionApprovalStatus } from "../src/documents";
import { type Member } from "../src/identity";
import * as postgres from "../src/schema";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

const id = (n: number) =>
  `00000000-0000-4000-8000-${(0xda0000 + n).toString(16).padStart(12, "0")}`;
const organisationId = id(1);
const owner = id(2);
const second = id(3);
const captain = id(4);
const doc = id(6);
const work = id(7);
const original = id(10);
const intermediate = id(11);
const current = id(12);
const answeredAt = new Date("2026-11-20T09:00:00.000Z");
const organisation = {
  id: organisationId,
  provider: "dev" as const,
  externalId: "approval-evidence",
  initiativeAccessMode: "scoped" as const,
};

const humans = [
  { id: owner, organisationId, subject: "owner", displayName: "Owner", role: "admin" as const },
  { id: second, organisationId, subject: "reviewer", displayName: "Reviewer" },
];
const agent = {
  id: captain,
  organisationId,
  subject: "pioneer",
  displayName: "Pioneer",
  agentRank: "captain" as const,
  agentFleet: "alpha",
  agentModel: "example-model",
  agentIrcNick: "Pioneer",
  username: "Pioneer",
  registeredById: owner,
};
const projects = [original, intermediate, current].map((projectId, index) => ({
  id: projectId,
  organisationId,
  key: `NAV${index + 1}`,
  name: `Navigation ${index + 1}`,
  defaultStateId: id(20 + index),
  leadId: owner,
  createdByUserId: owner,
  initiativeId: id(30 + index),
}));
const states = projects.map((project) => ({
  id: project.defaultStateId,
  organisationId,
  projectId: project.id,
  name: "Todo",
  type: "unstarted" as const,
  position: 1,
  isDefault: true,
}));
const initiatives = projects.map((project) => ({
  id: project.initiativeId,
  organisationId,
  name: project.name,
  ownerId: owner,
}));
const memberships = [projects[0]!, projects[2]!].map(({ initiativeId }) => ({
  organisationId,
  initiativeId,
  userId: captain,
  role: "contributor" as const,
}));
const issue = {
  id: work,
  organisationId,
  projectId: current,
  stateId: states[2]!.id,
  number: 1,
  identifier: "NAV3-1",
  title: "Navigation",
  summary: "Plan the navigation.",
  createdById: owner,
};
const frontend = { id: id(70), organisationId, name: "Frontend", color: "#123456" };
const labelled = { organisationId, issueId: work, labelId: frontend.id };
const document = {
  id: doc,
  organisationId,
  issueId: work,
  originalProjectId: original,
  reference: "NAV1-DOC-1",
  type: "spec" as const,
  authorId: owner,
  currentRevision: 2,
};
const revisions = [1, 2].map((number) => ({
  organisationId,
  documentId: doc,
  number,
  title: `Draft ${number}`,
  content: "Navigation specification.",
  authorId: owner,
}));
const approval = (revision: number) => ({
  documentApproval: { issueId: work, documentId: doc, documentRevision: revision },
  options: [
    { id: approveDocument, label: "Approve document" },
    { id: requestDesignChanges, label: "Request changes" },
  ],
  recommendedOptionId: approveDocument,
});
const progress = {
  mode: "all" as const,
  ruleVersion: id(40),
  approvers: [owner, second],
  approvedBy: [owner, second],
};

const accepted = {
  selectedOptionId: approveDocument,
  acceptedAt: answeredAt,
  acceptedByUserId: owner,
};
const choices = approval(1);
const decision = (n: number, projectId: string, revision = 1) => ({
  id: id(n),
  organisationId,
  projectId,
  identifier: `D-000${n}-NAV1`,
  recordedById: owner,
  decidedOn: "2026-11-20",
  madeByType: "human" as const,
  title: "Approve the specification",
  decision: "Review this published revision.",
  choices: approval(revision),
});
const reopened = { ...decision(51, original), status: "proposed" as const, version: 5 };
const superseded = { ...decision(52, original), ...accepted, status: "superseded" as const };
const restricted = { ...decision(53, intermediate), ...accepted, status: "accepted" as const };
const newer = { ...decision(54, current, 2), ...accepted, status: "accepted" as const };
const rejected = {
  ...decision(55, original),
  status: "rejected" as const,
  selectedOptionId: requestDesignChanges,
  rejectedAt: answeredAt,
  rejectedByUserId: second,
  answerNotes: "Private answer comment.",
  choices: {
    ...choices,
    documentApproval: { ...choices.documentApproval, revisionNotes: "Explain the fallback." },
  },
};
const agentAnswer = {
  ...decision(56, original),
  ...accepted,
  acceptedByUserId: captain,
  status: "accepted" as const,
};
const noActor = {
  ...decision(57, original),
  ...accepted,
  acceptedByUserId: null,
  status: "accepted" as const,
};
const decisions = [reopened, superseded, restricted, newer, rejected, agentAnswer, noActor];
const links = decisions.map(({ id: decisionId }) => ({
  organisationId,
  decisionId,
  issueId: work,
}));
const historical = {
  organisationId,
  decisionId: reopened.id,
  number: 2,
  snapshot: {
    ...accepted,
    acceptedAt: answeredAt.toISOString(),
    status: "accepted",
    choices,
    approvalProgress: progress,
  },
  savedBy: { userId: second, displayName: "Reviewer", available: true, kind: "human" },
  changedFields: ["status", "approvalProgress"],
};
const history = [
  historical,
  { ...historical, number: 3, snapshot: { ...historical.snapshot, status: "superseded" } },
  { ...historical, number: 4 },
];

type PgDb = (typeof Database)["Service"];
type SqliteDb = import("../src/db/sqlite").SqliteDatabase;

function seedPostgres(db: PgDb) {
  return db.transaction((tx) =>
    Effect.gen(function* () {
      yield* tx.insert(postgres.organisations).values(organisation);
      yield* tx.insert(postgres.users).values([...humans, agent]);
      yield* tx.insert(postgres.initiatives).values(initiatives);
      yield* tx.insert(postgres.projects).values(projects);
      yield* tx.insert(postgres.states).values(states);
      yield* tx.insert(postgres.initiativeMemberships).values(memberships);
      yield* tx.insert(postgres.issues).values(issue);
      yield* tx.insert(postgres.labels).values(frontend);
      yield* tx.insert(postgres.issueLabels).values(labelled);
      yield* insertIssueDocumentsPostgres(tx, document);
      yield* tx.insert(postgres.documentRevisions).values(revisions);
      yield* tx.insert(postgres.decisions).values(decisions);
      yield* tx.insert(postgres.decisionIssues).values(links);
      yield* tx.insert(postgres.decisionRevisions).values(history);
      return yield* tx.select().from(postgres.users);
    }),
  );
}

function seedSqlite(db: SqliteDb) {
  return db.transaction((tx) =>
    Effect.gen(function* () {
      yield* tx.insert(sqlite.organisations).values(organisation);
      yield* tx
        .insert(sqlite.users)
        .values([...humans, { ...agent, ...agentNameValues({ name: agent.displayName }) }]);
      yield* tx.insert(sqlite.initiatives).values(initiatives);
      yield* tx.insert(sqlite.projects).values(projects);
      yield* tx
        .insert(sqlite.states)
        .values(states.map((state) => ({ ...state, ...workflowStateNameValues(state) })));
      yield* tx.insert(sqlite.initiativeMemberships).values(memberships);
      yield* tx.insert(sqlite.issues).values({ ...issue, ...issueTextValues(issue) });
      yield* tx.insert(sqlite.labels).values(frontend);
      yield* tx.insert(sqlite.issueLabels).values(labelled);
      yield* insertIssueDocumentsSqlite(tx, document);
      yield* tx.insert(sqlite.documentRevisions).values(revisions);
      yield* tx
        .insert(sqlite.decisions)
        .values(decisions.map((row) => ({ ...row, ...decisionTextValues(row) })));
      yield* tx.insert(sqlite.decisionIssues).values(links);
      yield* tx.insert(sqlite.decisionRevisions).values(history);
      return yield* tx.select().from(sqlite.users);
    }),
  );
}

function statusScenarios(reader: Member, members: readonly Omit<Member, "source">[]) {
  const updateProject = (change: Partial<typeof postgres.projects.$inferInsert>) =>
    onBackend({
      postgres: (db) =>
        db.update(postgres.projects).set(change).where(eq(postgres.projects.id, current)),
      sqlite: ({ db }) =>
        db.update(sqlite.projects).set(change).where(eq(sqlite.projects.id, current)),
    });
  const updateDecision = (change: Partial<typeof postgres.decisions.$inferInsert>) =>
    onBackend({
      postgres: (db) =>
        db.update(postgres.decisions).set(change).where(eq(postgres.decisions.id, newer.id)),
      sqlite: ({ db }) =>
        db.update(sqlite.decisions).set(change).where(eq(sqlite.decisions.id, newer.id)),
    });
  const updateDocument = (change: Partial<typeof postgres.documents.$inferInsert>) =>
    onBackend({
      postgres: (db) =>
        db.update(postgres.documents).set(change).where(eq(postgres.documents.id, doc)),
      sqlite: ({ db }) =>
        db.update(sqlite.documents).set(change).where(eq(sqlite.documents.id, doc)),
    });
  const updateKind = (type: "spec" | "design") =>
    onBackend({
      postgres: (db) =>
        db.update(postgres.issueDocuments).set({ type }).where(eq(postgres.issueDocuments.id, doc)),
      sqlite: ({ db }) =>
        db.update(sqlite.issueDocuments).set({ type }).where(eq(sqlite.issueDocuments.id, doc)),
    });
  const latest = () => revisionApprovalStatus(reader, "nav1-doc-1", 2);
  return Effect.gen(function* () {
    expect(yield* latest()).toMatchObject({
      required: false,
      status: "approved",
      satisfiesCurrentRule: null,
    });
    expect(yield* Effect.flip(revisionApprovalStatus(reader, doc, 3))).toMatchObject({
      status: 404,
    });
    const outsider = { ...members.find((m) => m.id === second)!, source: "rest" as const };
    expect(yield* Effect.flip(revisionApprovalStatus(outsider, doc, 2))).toMatchObject({
      status: 404,
    });
    expect(
      yield* Effect.flip(revisionApprovalStatus({ ...reader, organisationId: id(100) }, doc, 2)),
    ).toMatchObject({ status: 404 });

    yield* updateProject({ requiredHumanApprovalTypes: ["spec"] });
    expect(yield* latest()).toMatchObject({
      required: true,
      appliesToCurrentRevision: true,
      satisfiesCurrentRule: true,
    });
    const older = yield* revisionApprovalStatus(reader, doc, 1);
    expect(older).toMatchObject({
      required: true,
      previousProject: true,
      appliesToCurrentRevision: false,
      satisfiesCurrentRule: null,
    });
    expect(older.decisionReference).not.toBe(restricted.identifier);

    yield* updateProject({ humanApprovalApprovers: { spec: second } });
    expect(yield* latest()).toMatchObject({
      satisfiesCurrentRule: false,
      mode: "any",
      approvers: [{ userId: second, eligible: false, approved: false }],
    });
    const { mode, ruleVersion, approvers } = progress;
    yield* updateProject({
      humanApprovalApprovers: {},
      humanApprovalRules: { spec: { mode, approvers, ruleVersion } },
    });
    expect(yield* latest()).toMatchObject({
      satisfiesCurrentRule: false,
      mode: "all",
      approvers: [
        { userId: owner, eligible: true, approved: false },
        { userId: second, approved: false },
      ],
    });
    yield* updateDecision({ approvalProgress: progress });
    expect(yield* latest()).toMatchObject({
      satisfiesCurrentRule: true,
      approvers: [{ approved: true }, { approved: true }],
    });
    const any = { mode: "any" as const, approvers, ruleVersion: id(41) };
    yield* updateProject({ humanApprovalRules: { spec: any } });
    expect(yield* latest()).toMatchObject({ status: "approved", satisfiesCurrentRule: false });
    yield* updateDecision({ approvalProgress: { ...any, approvedBy: [owner] } });
    expect(yield* latest()).toMatchObject({
      mode: "any",
      satisfiesCurrentRule: true,
      approvers: [{ approved: true }, { approved: false }],
    });

    yield* updateProject({ humanApprovalRules: {}, humanApprovalApprovers: { spec: second } });
    expect(yield* latest()).toMatchObject({ satisfiesCurrentRule: false });
    yield* updateProject({ humanApprovalApprovers: {} });
    expect(yield* latest()).toMatchObject({ satisfiesCurrentRule: true, approvers: [] });
    yield* updateDecision({ status: "superseded" });
    expect(yield* latest()).toMatchObject({ status: "missing", satisfiesCurrentRule: false });
    yield* updateDecision({ status: "accepted" });
    yield* updateDocument({ archivedAt: answeredAt });
    expect(yield* latest()).toMatchObject({
      required: true,
      appliesToCurrentRevision: false,
      satisfiesCurrentRule: null,
    });
    yield* updateDocument({ archivedAt: null });
    yield* updateKind("design");
    yield* updateProject({ requireFrontendDesignApproval: true });
    expect(yield* latest()).toMatchObject({
      required: true,
      missingScreenshot: true,
      status: "missing",
      satisfiesCurrentRule: false,
    });
    yield* updateKind("spec");
    yield* updateProject({ requireFrontendDesignApproval: false });

    yield* updateDecision({ projectId: original });
    expect(yield* latest()).toMatchObject({
      previousProject: true,
      status: "approved",
      satisfiesCurrentRule: false,
    });
    yield* updateDecision({ projectId: intermediate });
    expect(yield* latest()).toMatchObject({
      previousProject: false,
      status: "missing",
      decisionReference: null,
      satisfiesCurrentRule: false,
    });
    yield* updateDecision({ projectId: current, approvalProgress: null });
    yield* updateProject({ requiredHumanApprovalTypes: [], humanApprovalRules: {} });
  });
}

function scenarios(members: readonly Omit<Member, "source">[]) {
  return Effect.gen(function* () {
    const human = { ...members.find(({ id }) => id === owner)!, source: "rest" as const };
    const reader = { ...members.find(({ id }) => id === captain)!, source: "rest" as const };
    yield* statusScenarios(reader, members);
    const first = yield* listRevisionApprovalEvidence(reader, "nav1-doc-1", 1, { limit: 1 });
    expect(first.items).toMatchObject([
      {
        decisionId: reopened.id,
        currentStatus: "proposed",
        outcomes: [
          {
            answer: "approved",
            answeredAt: answeredAt.toISOString(),
            approvalProgress: progress,
          },
        ],
      },
    ]);
    expect(first.nextCursor).toBeTruthy();
    const rest = yield* listRevisionApprovalEvidence(reader, doc, 1, { cursor: first.nextCursor! });
    const byId = new Map(rest.items.map((row) => [row.decisionId, row]));
    expect([...byId.keys()]).toEqual([superseded.id, rejected.id, agentAnswer.id, noActor.id]);
    expect(byId.get(superseded.id)?.outcomes).toMatchObject([
      { answer: "approved", answeredByUserId: owner },
    ]);
    expect(byId.get(rejected.id)?.outcomes).toMatchObject([
      {
        answer: "changesRequested",
        revisionNotes: "Explain the fallback.",
        answerNotes: null,
      },
    ]);
    expect(byId.get(agentAnswer.id)?.outcomes).toEqual([]);
    expect(byId.get(noActor.id)?.outcomes).toEqual([]);

    const admin = yield* listRevisionApprovalEvidence(human, doc, 1, {});
    expect(
      admin.items.find(({ decisionId }) => decisionId === restricted.id)?.outcomes,
    ).toHaveLength(1);
    expect(
      admin.items.find(({ decisionId }) => decisionId === rejected.id)?.outcomes[0]?.answerNotes,
    ).toBe("Private answer comment.");

    const latest = yield* listRevisionApprovalEvidence(reader, doc, 2, {});
    expect(latest.items.map(({ decisionId }) => decisionId)).toEqual([newer.id]);
    yield* changeDecisionAnswer(human, newer.id, {
      status: "proposed",
      version: 1,
      reason: "Review the fallback again.",
    });
    expect(yield* revisionApprovalStatus(reader, doc, 2)).toMatchObject({
      status: "proposed",
      decisionReference: newer.identifier,
    });
    const reopenedLatest = yield* listRevisionApprovalEvidence(reader, doc, 2, {});
    expect(reopenedLatest.items).toMatchObject([
      {
        decisionId: newer.id,
        currentStatus: "proposed",
        outcomes: [{ answer: "approved", answeredByUserId: owner }],
      },
    ]);
    expect(
      yield* Effect.flip(
        listRevisionApprovalEvidence(reader, doc, 2, { cursor: first.nextCursor! }),
      ),
    ).toMatchObject({ status: 400 });
    expect(yield* Effect.flip(listRevisionApprovalEvidence(reader, doc, 3, {}))).toMatchObject({
      status: 404,
    });
    expect(yield* Effect.flip(listRevisionApprovalEvidence(reader, id(99), 1, {}))).toMatchObject({
      status: 404,
    });
    expect(
      yield* Effect.flip(
        listRevisionApprovalEvidence({ ...reader, organisationId: id(100) }, doc, 1, {}),
      ),
    ).toMatchObject({ status: 404 });
  });
}

const exercise = (backend: SelectedDatabaseValue, members: readonly Omit<Member, "source">[]) =>
  scenarios(members).pipe(Effect.provideService(SelectedDatabase, backend));

test("reads exact document approval evidence on SQLite", () =>
  withSqlite((db) =>
    Effect.flatMap(seedSqlite(db), (members) =>
      exercise({ backend: "sqlite", ...sqliteIssueActivity(db, () => Effect.void) }, members),
    ),
  ));

describe.skipIf(!testDatabase)("PostgreSQL document approval evidence", () => {
  test("reads exact, authorised revision evidence", async () => {
    const local = await isolatedDatabase("approval_evidence");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* Database;
          const members = yield* seedPostgres(db);
          yield* exercise({ backend: "postgres", db }, members);
        }).pipe(Effect.provide(databaseLayer(local.url, 2))),
      );
    } finally {
      await local.drop();
    }
  });
});
