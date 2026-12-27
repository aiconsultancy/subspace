import { expect, test } from "bun:test";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import { workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { HumanApprovalRules } from "../src/human-approval-rules";
import type { Member } from "../src/identity";
import { lockInitiativeWrites } from "../src/organisation-lock";
import * as pg from "../src/schema";
import {
  decodeChatAction,
  type ChatAction,
  type ChatReceipt,
} from "../src/stores/chat-actions/contract";
import { chatActionsPostgres } from "../src/stores/chat-actions/postgres";
import { chatActionsSqlite } from "../src/stores/chat-actions/sqlite";
import { issueDocumentJoin } from "../src/stores/documents/issue-home";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

const organisationId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const org = { id: organisationId, provider: "dev" as const, externalId: "chat-actions" };
const fleet = { id: crypto.randomUUID(), organisationId, slug: "alpha", name: "Alpha" };
const owner = {
  id: crypto.randomUUID(),
  organisationId,
  subject: "owner@example.com",
  displayName: "Owner",
  role: "admin" as const,
};
const reviewer = {
  ...owner,
  id: crypto.randomUUID(),
  subject: "reviewer@example.com",
  displayName: "Reviewer",
};
const officer = {
  id: crypto.randomUUID(),
  organisationId,
  subject: "officer@example.com",
  ...agentNameValues({ name: "Pioneer" }),
  agentRank: "rearAdmiral" as const,
  agentFleet: "alpha",
  agentFleetId: fleet.id,
  agentModel: "example-model",
  agentIrcNick: "Pioneer",
  username: "Pioneer",
  registeredById: owner.id,
};
const state = {
  id: crypto.randomUUID(),
  organisationId,
  projectId,
  name: "Todo",
  type: "unstarted" as const,
  position: 1,
  isDefault: true,
};
const project = {
  id: projectId,
  organisationId,
  key: "NAV",
  name: "Navigation",
  leadId: owner.id,
  createdByUserId: owner.id,
  defaultStateId: state.id,
  requiredHumanApprovalTypes: ["spec"],
  humanApprovalRules: {
    spec: { mode: "all" as const, approvers: [reviewer.id], ruleVersion: crypto.randomUUID() },
  },
};
const issue = {
  action: "issue-request",
  input: { title: "Route", summary: "Try this", description: "Details" },
} as const;
const draft = {
  action: "draft-document",
  input: {
    title: "Plan",
    summary: "Check the plan",
    content: "First revision",
    requestApproval: true,
  },
} as const;
const status = { action: "status", input: null } as const;

test("signed actions reject extra fields and empty drafts", () => {
  expect(decodeChatAction(draft)).toEqual(draft);
  for (const invalid of [
    { ...issue, actorId: owner.id },
    { ...issue, input: { ...issue.input, assigneeId: reviewer.id } },
    { ...draft, input: { ...draft.input, content: "  " } },
    { ...status, input: {} },
  ]) {
    expect(() => decodeChatAction(invalid)).toThrow();
  }
});

type Actions = ReturnType<typeof chatActionsPostgres>;
type Transaction = <A, E>(
  use: (actions: Actions) => Effect.Effect<A, E>,
) => Effect.Effect<A, unknown>;
function scenario(
  users: readonly (typeof pg.users.$inferSelect)[],
  transaction: Transaction,
  archive: Effect.Effect<unknown, unknown>,
  configure: (
    rules: (typeof pg.projects.$inferSelect)["humanApprovalRules"],
  ) => Effect.Effect<unknown, unknown>,
) {
  return Effect.gen(function* () {
    const actor = (id: string): Member => ({
      ...users.find((row) => row.id === id)!,
      source: "rest",
      relayedCrew: null,
    });
    const human = actor(owner.id);
    const agent = actor(officer.id);
    const apply = (command: ChatAction, proposer = agent) =>
      transaction((actions) => actions.apply(human, projectId, command, proposer));
    const deliver = (command: ChatAction, receipt: ChatReceipt) =>
      transaction((actions) => actions.deliver(human, projectId, command, receipt));
    const snapshot = yield* apply(status);
    const { spec } = project.humanApprovalRules;
    const invalidRules: HumanApprovalRules[] = [
      {},
      { spec, design: spec },
      { spec: { ...spec, approvers: [reviewer.id, crypto.randomUUID()] } },
    ];
    for (const rules of invalidRules) {
      yield* configure(rules);
      expect(yield* Effect.flip(apply(draft))).toMatchObject({ status: 409 });
    }
    yield* configure({ spec });
    // A human cannot propose an approval. A late refusal must also roll back both counters.
    expect(yield* Effect.flip(apply(draft, human))).toMatchObject({ status: 403 });
    const created = yield* apply(issue);
    expect(yield* deliver(issue, created)).toEqual({
      outcome: "issue-created",
      reference: "NAV-1",
    });
    const submitted = yield* apply(draft);
    expect(yield* deliver(draft, submitted)).toEqual({
      outcome: "draft-submitted",
      reference: "NAV-DOC-1",
    });
    const plain = { ...draft, input: { ...draft.input, requestApproval: false } };
    expect(yield* deliver(plain, yield* apply(plain))).toEqual({
      outcome: "draft-recorded",
      reference: "NAV-DOC-2",
    });
    expect(yield* deliver(status, snapshot)).toMatchObject({
      outcome: "status",
      status: { project: "Navigation", issues: [{ count: 3 }] },
    });
    yield* archive;
    expect(yield* Effect.flip(deliver(issue, created))).toMatchObject({ status: 403 });
    expect(yield* Effect.flip(deliver(draft, submitted))).toMatchObject({ status: 403 });
  });
}

test("SQLite executes and delivers chat actions in the caller's transaction", () =>
  withSqlite((db) =>
    Effect.gen(function* () {
      yield* db.insert(sqlite.organisations).values(org);
      yield* db.insert(sqlite.fleets).values(fleet);
      yield* db.insert(sqlite.users).values([owner, reviewer, officer]);
      yield* db.insert(sqlite.projects).values(project);
      yield* db.insert(sqlite.states).values({ ...state, ...workflowStateNameValues(state) });
      const activity = sqliteIssueActivity(db, () => Effect.void);
      yield* scenario(
        yield* db.select().from(sqlite.users),
        (use) =>
          activity.withIssueActivity((tx, append) =>
            use(chatActionsSqlite(tx, append, activity.publishAfterCommit)),
          ),
        db.update(sqlite.issues).set({ archivedAt: new Date() }),
        (rules) => db.update(sqlite.projects).set({ humanApprovalRules: rules }),
      );
      expect(yield* db.select().from(sqlite.decisions)).toMatchObject([
        { status: "proposed", recordedById: officer.id },
      ]);
      expect(
        yield* db
          .select({ type: sqlite.issueDocuments.type, authorId: sqlite.documents.authorId })
          .from(sqlite.issueDocuments)
          .innerJoin(sqlite.documents, issueDocumentJoin(sqlite))
          .orderBy(sqlite.issueDocuments.reference),
      ).toMatchObject([
        { type: "spec", authorId: owner.id },
        { type: "general", authorId: owner.id },
      ]);
    }),
  ));

test.skipIf(!testDatabase)(
  "PostgreSQL executes and delivers chat actions in the caller's transaction",
  async () => {
    const fixture = await isolatedDatabase("chat_actions");
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const db = yield* Database;
            yield* db.insert(pg.organisations).values(org);
            yield* db.insert(pg.fleets).values(fleet);
            yield* db.insert(pg.users).values([owner, reviewer, officer]);
            yield* db.insert(pg.projects).values(project);
            yield* db.insert(pg.states).values(state);
            yield* scenario(
              yield* db.select().from(pg.users),
              (use) =>
                db.transaction((tx) =>
                  Effect.andThen(
                    lockInitiativeWrites(tx, organisationId),
                    use(chatActionsPostgres(tx)),
                  ),
                ),
              db.update(pg.issues).set({ archivedAt: new Date() }),
              (rules) => db.update(pg.projects).set({ humanApprovalRules: rules }),
            );
            expect(yield* db.select().from(pg.decisions)).toMatchObject([
              { status: "proposed", recordedById: officer.id },
            ]);
            expect(
              yield* db
                .select({ type: pg.issueDocuments.type, authorId: pg.documents.authorId })
                .from(pg.issueDocuments)
                .innerJoin(pg.documents, issueDocumentJoin(pg))
                .orderBy(pg.issueDocuments.reference),
            ).toMatchObject([
              { type: "spec", authorId: owner.id },
              { type: "general", authorId: owner.id },
            ]);
          }).pipe(Effect.provide(databaseLayer(fixture.url))),
        ),
      );
    } finally {
      await fixture.drop();
    }
  },
);
