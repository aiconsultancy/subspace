import { createHash, randomUUID } from "node:crypto";
import { Effect, Schema } from "effect";
import { signedInAs } from "../../identity";
import { problem } from "../../problems";
import { chatDenied, routeTopics, type VerifiedEvent } from "../../project-chat-relay";
import { ChatAction, ChatReceipt } from "../chat-actions/contract";
import { AnswerCommand, QuestionCommand } from "../chat-questions/contract";
import { questionBinding, questionAnswer, questionStep } from "../chat-questions/policy";
import { currentAccess } from "../project-members/chat";
import { type Admission, type Store } from "./store";

const deny = () => Effect.fail(chatDenied());
const conflict = () => Effect.fail(problem(409, "Project chat admission is unavailable."));
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const strict = { onExcessProperty: "error" } as const;
const command = Schema.decodeUnknownSync(Schema.Union([ChatAction, AnswerCommand]), strict);
const requiredAccess = {
  status: "enquiry",
  reply: "enquiry",
  // questionAnswer checks the grant for the stored question topic at every step.
  advice: "enquiry",
  "issue-request": "order",
  "draft-document": "order",
} as const;
const isAnswer = (cmd: ReturnType<typeof command>): cmd is typeof AnswerCommand.Type =>
  cmd.action === "advice" || cmd.action === "reply";
const question = Schema.decodeUnknownSync(QuestionCommand, strict);
const code = Schema.decodeUnknownSync(Schema.Struct({ code: Schema.String }), strict);
const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(ChatReceipt), strict);
const decode = <A>(parse: (value: unknown) => A, input: unknown) =>
  Effect.try({ try: () => parse(input), catch: chatDenied });

export function operate(store: Store, { target, source, route, claim }: VerifiedEvent) {
  return Effect.gen(function* () {
    const { purpose, action, input, admissionId, actorId, requestId } = claim;
    if (!route.operations) return yield* deny();
    const link = { ...target, ...route.operations, tenantId: route.tenantId, actorId };
    if ((purpose === "apply" || purpose === "deliver") !== Boolean(admissionId))
      return yield* deny();
    const roster = store.questions.roster;
    if (purpose === "pair") {
      if (action !== "pair") return yield* deny();
      yield* currentAccess(roster, { source, target, action: "enquiry" });
      yield* store.links.pair(link, (yield* decode(code, input)).code);
      const actor = yield* store.member(target.userId);
      if (!actor) return yield* deny();
      yield* roster.audit(actor, {
        action: "projectChat.bindingChanged",
        entityType: "User",
        entityId: actor.id,
        summary: "Linked a project chat account.",
        changes: { platform: "slack", enabled: true },
      });
      return { outcome: "linked" } as const;
    }
    const bindingId = yield* store.links.verify(link);
    const { generation, conversationKind } = route;
    const questionTarget = {
      ...target,
      source,
      bindingId: questionBinding(route, bindingId),
      officerId: link.officerId,
      routeId: route.id,
      generation,
      actorId,
      conversationKind,
      requestId,
      adviceTopics: routeTopics(route),
    };
    if (purpose !== "admit" && purpose !== "apply" && purpose !== "deliver") {
      if (action !== purpose) return yield* deny();
      yield* currentAccess(roster, { target, source, action: "enquiry" });
      const step = yield* decode(question, { action, input });
      return yield* questionStep(store.questions, questionTarget, step);
    }
    const cmd = yield* decode(command, { action, input });
    if (cmd.action === "draft-document" && conversationKind !== "groupChat") return yield* deny();
    yield* currentAccess(roster, {
      target,
      source,
      action: requiredAccess[cmd.action],
    });
    // Re-signing changes observation time. The event, original timestamp, binding and intent must remain identical.
    const eventKey = hash([route.id, requestId]);
    const requestDigest = hash([
      generation,
      route.appId,
      route.conversationId,
      conversationKind,
      link,
      bindingId,
      route.adviceTopics ?? route.adviceTopic,
      claim.sourceAt,
      cmd,
    ]);
    const row = yield* store.find(eventKey);
    const now = new Date();
    if (row && (row.requestDigest !== requestDigest || row.expiresAt <= now))
      return yield* conflict();
    if (
      purpose !== "admit" &&
      (!row || row.id !== admissionId || (purpose === "deliver" && !row.receipt))
    )
      return yield* conflict();
    if (isAnswer(cmd)) {
      const answer = yield* questionAnswer(
        store.questions,
        questionTarget,
        cmd.action,
        cmd.input,
        purpose,
        row?.id,
      );
      if (purpose === "deliver") return answer;
      if (purpose === "apply" && !row?.receipt)
        yield* store.save(eventKey, JSON.stringify({ outcome: answer.outcome }));
    } else if (purpose !== "admit") {
      if (!row) return yield* conflict();
      return yield* execute(store, target, source, link.officerId, cmd, row, purpose);
    }
    if (purpose === "admit")
      return yield* admit(store, target.organisationId, eventKey, requestDigest, now, row);
    return { outcome: "applied" } as const;
  });
}
function admit(
  store: Store,
  organisationId: string,
  eventKey: string,
  requestDigest: string,
  now: Date,
  row: Admission | undefined,
) {
  return Effect.gen(function* () {
    const id = row?.id ?? randomUUID();
    if (!row) {
      yield* store.purge(now);
      yield* store.insert({
        organisationId: organisationId,
        id,
        eventKey,
        requestDigest,
        receipt: null,
        expiresAt: new Date(now.getTime() + 86400000),
      });
    }
    return { outcome: "admitted", admissionId: id } as const;
  });
}
function execute(
  store: Store,
  target: VerifiedEvent["target"],
  source: VerifiedEvent["source"],
  officerId: string,
  cmd: ChatAction,
  row: Admission,
  purpose: "apply" | "deliver",
) {
  return Effect.gen(function* () {
    if (purpose === "apply" && row.receipt) return { outcome: "applied" } as const;
    if (purpose === "deliver" && !row.receipt) return yield* conflict();
    const human = yield* store.member(target.userId);
    if (!human || human.agentRank) return yield* deny();
    const member = signedInAs(human, source);
    if (purpose === "deliver")
      return yield* store.actions.deliver(
        member,
        target.projectId,
        cmd,
        yield* decode(receipt, row.receipt),
      );
    const officer = yield* store.member(officerId);
    if (officer?.agentRank !== "rearAdmiral") return yield* deny();
    const result = yield* store.actions.apply(
      member,
      target.projectId,
      cmd,
      signedInAs(officer, source),
    );
    yield* store.save(row.eventKey, JSON.stringify(result));

    return { outcome: "applied" } as const;
  });
}
