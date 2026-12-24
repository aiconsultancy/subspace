import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { Database, databaseLayer } from "../src/db";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import { workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import * as pg from "../src/schema";
import {
  AnswerCommand,
  QuestionCommand,
  type QuestionStore,
  type QuestionTarget,
} from "../src/stores/chat-questions/contract";
import { questionStep, questionAnswer } from "../src/stores/chat-questions/policy";
import { questionStorePostgres } from "../src/stores/chat-questions/postgres";
import { questionStoreSqlite } from "../src/stores/chat-questions/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

const id = () => crypto.randomUUID();
const organisationId = id();
const projectId = id();
const org = { id: organisationId, provider: "dev" as const, externalId: "questions" };
const fleet = { id: id(), organisationId, slug: "north", name: "North" };
const admin = {
  id: id(),
  organisationId,
  subject: "admin@example.com",
  displayName: "Admin",
  role: "admin" as const,
};
const recipient = {
  id: id(),
  organisationId,
  subject: "member@example.com",
  displayName: "Recipient",
  role: "member" as const,
};
const officer = {
  id: id(),
  organisationId,
  subject: "agent@example.com",
  ...agentNameValues({ name: "Orion" }),
  agentRank: "rearAdmiral" as const,
  agentFleet: fleet.slug,
  agentFleetId: fleet.id,
  agentModel: "example",
  agentIrcNick: "Orion",
  username: "Orion",
  registeredById: admin.id,
};
const state = {
  id: id(),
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
  leadId: admin.id,
  createdByUserId: admin.id,
  defaultStateId: state.id,
};
const identity = {
  organisationId,
  projectId,
  routeId: id(),
  generation: id(),
  officerId: officer.id,
  actorId: "A123",
  bindingId: id(),
};
const target: QuestionTarget = {
  ...identity,
  userId: recipient.id,
  conversationKind: "im",
  requestId: id(),
  source: "provisioned",
  adviceTopics: ["launch"],
};
const row = {
  ...identity,
  operatorId: admin.id,
  recipientId: recipient.id,
  text: "Ready to launch?",
  expiresAt: new Date(Date.now() + 60_000),
};
const questionId = id();
const messageId = "message.1";
const answer = { questionId, messageId, text: "Yes." };
const admission = id();

test("question and response inputs reject untrusted scope, blank text and missing delivery identity", () => {
  const command = Schema.decodeUnknownSync(QuestionCommand, { onExcessProperty: "error" });
  const response = Schema.decodeUnknownSync(AnswerCommand, { onExcessProperty: "error" });
  expect(() => command({ action: "record-question", input: { questionId } })).toThrow();
  expect(() =>
    command({ action: "claim-question", input: { questionId, actorId: "override" } }),
  ).toThrow();
  expect(() => response({ action: "reply", input: { ...answer, text: "  " } })).toThrow();
  expect(() => response({ action: "advice", input: { ...answer, topic: "override" } })).toThrow();
});

function lifecycle(store: QuestionStore) {
  return Effect.gen(function* () {
    yield* store.create({ ...row, id: questionId });
    const question = { questionId };
    const claim = (override: Partial<QuestionTarget> = {}) =>
      questionStep(
        store,
        { ...target, ...override },
        { action: "claim-question", input: question },
      );
    for (const scope of [
      { userId: id() },
      { actorId: "other" },
      { generation: id() },
      { bindingId: id() },
      { projectId: id() },
      { officerId: id() },
      { routeId: id() },
    ]) {
      expect(yield* Effect.flip(claim(scope))).toMatchObject({ status: 403 });
    }
    expect(
      yield* questionStep(store, target, { action: "prepare-question", input: question }),
    ).toEqual({
      outcome: "question-prepared",
      issuedId: questionId,
    });
    expect(yield* claim()).toEqual({
      outcome: "question-claimed",
      issuedId: questionId,
      text: row.text,
      answerAction: "reply",
    });
    expect(yield* claim()).toEqual({
      outcome: "question-delivery-uncertain",
      issuedId: questionId,
    });
    const retry = { ...target, requestId: id() };
    const record = () =>
      questionStep(store, retry, { action: "record-question", input: { questionId, messageId } });
    expect(yield* Effect.flip(record())).toMatchObject({ status: 403 });
    expect(
      yield* Effect.flip(
        questionStep(store, retry, { action: "question-delivery", input: question }),
      ),
    ).toMatchObject({ status: 403 });
    yield* questionStep(store, target, { action: "question-delivery", input: question });
    expect(
      yield* Effect.flip(
        questionStep(store, target, { action: "question-delivery", input: question }),
      ),
    ).toMatchObject({ status: 403 });
    expect(
      yield* Effect.flip(questionAnswer(store, target, "reply", answer, "admit")),
    ).toMatchObject({ status: 403 });
    expect(yield* record()).toEqual(yield* record());
    expect(yield* claim()).toEqual({ outcome: "question-delivered", issuedId: questionId });
    expect(
      yield* Effect.flip(
        questionStep(store, target, {
          action: "record-question",
          input: { questionId, messageId: "other" },
        }),
      ),
    ).toMatchObject({ status: 409 });
    expect(
      yield* Effect.flip(
        questionAnswer(store, target, "reply", { ...answer, messageId: null }, "admit"),
      ),
    ).toMatchObject({ status: 403 });
    expect(
      yield* Effect.flip(questionAnswer(store, target, "advice", answer, "admit")),
    ).toMatchObject({ status: 403 });
    yield* questionAnswer(store, target, "reply", answer, "admit");
    expect(
      yield* Effect.flip(questionAnswer(store, target, "reply", answer, "deliver", admission)),
    ).toMatchObject({ status: 403 });
    for (const phase of ["apply", "apply", "deliver"] as const) {
      expect(yield* questionAnswer(store, target, "reply", answer, phase, admission)).toEqual({
        outcome: "answer-recorded",
        issuedId: questionId,
      });
    }
    expect(
      yield* Effect.flip(questionAnswer(store, target, "reply", answer, "apply", id())),
    ).toMatchObject({ status: 409 });
    expect(
      yield* Effect.flip(
        questionAnswer(store, target, "reply", { ...answer, text: "No." }, "apply", admission),
      ),
    ).toMatchObject({ status: 409 });
    expect((yield* store.find(organisationId, questionId))?.answer).toBe(answer.text);
    const group = { ...target, conversationKind: "groupChat" };
    const advice = { questionId: id(), messageId: null, text: "Wait." };
    yield* store.create({ ...row, id: advice.questionId, topic: "launch" });
    const topics = (values: string[]) =>
      store.roster.setTopics(organisationId, projectId, recipient.id, values);
    expect(
      yield* Effect.flip(questionStep(store, group, { action: "claim-question", input: advice })),
    ).toMatchObject({
      status: 403,
    });
    yield* topics(["launch"]);
    expect(
      yield* questionStep(store, group, { action: "claim-question", input: advice }),
    ).toMatchObject({
      answerAction: "advice",
    });
    yield* questionStep(store, group, { action: "question-delivery", input: advice });
    const deliver = (messageId: string) =>
      questionStep(store, group, {
        action: "record-question",
        input: { questionId: advice.questionId, messageId },
      });
    expect(yield* Effect.flip(deliver(messageId))).toMatchObject({ status: 409 });
    yield* deliver("message.2");
    yield* questionAnswer(store, group, "advice", advice, "admit");
    yield* topics([]);
    expect(
      yield* Effect.flip(questionAnswer(store, group, "advice", advice, "apply", id())),
    ).toMatchObject({ status: 403 });
    yield* topics(["launch"]);
    yield* questionAnswer(store, group, "advice", advice, "apply", id());
    for (const changes of [{ expiresAt: new Date(0) }, { operatorId: recipient.id }]) {
      const expired = id();
      yield* store.create({ ...row, id: expired, ...changes });
      expect(
        yield* Effect.flip(
          questionStep(store, target, { action: "claim-question", input: { questionId: expired } }),
        ),
      ).toMatchObject({ status: 403 });
    }
  });
}
test("SQLite binds delivery and replies to one current recipient", () =>
  withSqlite((db) =>
    db.transaction((tx) =>
      Effect.gen(function* () {
        yield* tx.insert(sqlite.organisations).values(org);
        yield* tx.insert(sqlite.fleets).values(fleet);
        yield* tx.insert(sqlite.users).values([admin, recipient, officer]);
        yield* tx.insert(sqlite.projects).values(project);
        yield* tx.insert(sqlite.states).values({ ...state, ...workflowStateNameValues(state) });
        yield* lifecycle(questionStoreSqlite(tx));
      }),
    ),
  ));
test.skipIf(!testDatabase)(
  "PostgreSQL binds delivery and replies to one current recipient",
  async () => {
    const fixture = await isolatedDatabase("chat_questions");
    try {
      await Effect.runPromise(
        Effect.flatMap(Database, (db) =>
          db.transaction((tx) =>
            Effect.gen(function* () {
              yield* tx.insert(pg.organisations).values(org);
              yield* tx.insert(pg.fleets).values(fleet);
              yield* tx.insert(pg.users).values([admin, recipient, officer]);
              yield* tx.insert(pg.projects).values(project);
              yield* tx.insert(pg.states).values(state);
              yield* lifecycle(questionStorePostgres(tx));
            }),
          ),
        ).pipe(Effect.provide(databaseLayer(fixture.url, 4))),
      );
    } finally {
      await fixture.drop();
    }
  },
);
