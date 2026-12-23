import { createHash } from "node:crypto";
import { Effect } from "effect";
import { effectiveRole } from "../../identity";
import { problem } from "../../problems";
import type {
  AnswerCommand,
  QuestionCommand,
  QuestionRow,
  QuestionStore,
  QuestionTarget,
} from "./contract";

const denied = () => Effect.fail(problem(403, "Project question unavailable."));
const conflict = () => Effect.fail(problem(409, "The project question has already been used."));

/** Changing a destination must invalidate unsent questions even when the generation is reused. */
export function questionBinding(
  route: { appId: string; tenantId: string; conversationId: string; conversationKind: string },
  bindingId: string,
) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        route.appId,
        route.tenantId,
        route.conversationId,
        route.conversationKind,
        bindingId,
      ]),
    )
    .digest("hex");
}

/** A route rotation, changed link, retired administrator or revoked topic retires the question. */
function authorised(store: QuestionStore, target: QuestionTarget, id: string) {
  return Effect.gen(function* () {
    const row = yield* store.find(target.organisationId, id.toLowerCase());
    if (
      !row ||
      row.routeId !== target.routeId ||
      row.generation !== target.generation ||
      row.projectId !== target.projectId ||
      row.recipientId !== target.userId ||
      row.actorId !== target.actorId ||
      row.officerId !== target.officerId ||
      row.bindingId !== target.bindingId ||
      row.expiresAt.getTime() <= Date.now()
    )
      return yield* denied();
    const admin = yield* store.roster.actor(row.organisationId, row.operatorId);
    if (!admin?.active || admin.agentRank || effectiveRole(admin, target.source) !== "admin")
      return yield* denied();
    if (
      row.topic &&
      (row.topic !== target.adviceTopic ||
        !(yield* store.roster.topics(row.organisationId, row.projectId, row.recipientId)).includes(
          row.topic,
        ))
    )
      return yield* denied();
    return row;
  });
}

function audit(store: QuestionStore, row: QuestionRow, action: string, actorId: string) {
  return Effect.gen(function* () {
    const actor = yield* store.actor(row.organisationId, actorId);
    if (!actor) return yield* denied();
    yield* store.roster.audit(actor, {
      action,
      entityType: "ProjectChatQuestion",
      entityId: row.id,
      projectId: row.projectId,
      summary: "Updated a project chat question.",
      changes: { routeId: row.routeId, recipientId: row.recipientId },
    });
  });
}

/** Never grant a second send after an uncertain delivery. Reconciliation may supply the original message ID. */
export function questionStep(
  store: QuestionStore,
  target: QuestionTarget,
  action: (typeof QuestionCommand.Type)["action"],
  input: (typeof QuestionCommand.Type)["input"],
) {
  return Effect.gen(function* () {
    const row = yield* authorised(store, target, input.questionId);
    const issuedId = row.id;
    const delivered = { outcome: "question-delivered", issuedId };
    if (action === "prepare-question")
      return row.messageId ? delivered : { outcome: "question-prepared", issuedId };
    if (action === "claim-question") {
      if (row.messageId) return delivered;
      if (row.claimId) return { outcome: "question-delivery-uncertain", issuedId };
      yield* store.change(row, { claimId: target.requestId });
      yield* audit(store, row, "projectChat.questionDeliveryClaimed", row.officerId);
      return {
        outcome: "question-claimed",
        issuedId,
        text: row.text,
        answerAction: row.topic ? ("advice" as const) : ("reply" as const),
      };
    }
    if (action === "question-delivery") {
      if (row.messageId || row.claimId !== target.requestId || row.deliveryChecked)
        return yield* denied();
      yield* store.change(row, { deliveryChecked: true });
      return { outcome: "question-deliverable", issuedId };
    }
    if (!row.deliveryChecked || !("messageId" in input)) return yield* denied();
    if (row.messageId === input.messageId) return delivered;
    if (row.messageId || (yield* store.messageTaken(row, input.messageId)))
      return yield* conflict();
    yield* store.change(row, { messageId: input.messageId });
    yield* audit(store, row, "projectChat.questionDelivered", row.officerId);
    return delivered;
  });
}

export function questionAnswer(
  store: QuestionStore,
  target: QuestionTarget,
  action: (typeof AnswerCommand.Type)["action"],
  input: (typeof AnswerCommand.Type)["input"],
  phase: "admit" | "apply" | "deliver",
  admissionId?: string,
) {
  return Effect.gen(function* () {
    const row = yield* authorised(store, target, input.questionId);
    const expectedMessage = target.conversationKind === "groupChat" ? null : row.messageId;
    if (
      !row.messageId ||
      expectedMessage !== input.messageId ||
      Boolean(row.topic) !== (action === "advice")
    )
      return yield* denied();
    if (row.admissionId) {
      if (row.admissionId !== admissionId || row.answer !== input.text) return yield* conflict();
    } else if (phase === "apply") {
      if (!admissionId) return yield* denied();
      yield* store.change(row, { answer: input.text, admissionId });
      yield* audit(
        store,
        row,
        action === "advice" ? "projectChat.adviceRecorded" : "projectChat.answerRecorded",
        row.recipientId,
      );
    } else if (phase === "deliver") return yield* denied();
    return { outcome: "answer-recorded" as const, issuedId: row.id };
  });
}
