import { createHash, timingSafeEqual } from "node:crypto";
import { Effect } from "effect";
import { signedInAs } from "../../identity";
import { problem } from "../../problems";
import type { DecisionDto } from "../decision-reads/contract";
import type { DecisionChange } from "../decision-writes/policy";
import type { SlackActor, SlackAnswer, SlackDecisionStore, SlackRelay } from "./contract";

export const secretDigest = (value: string) => createHash("sha256").update(value).digest();

function admit(relay: SlackRelay | null, credential: string | undefined) {
  if (!relay) return Effect.fail(problem(404, "Slack decision relay is unavailable."));
  if (!credential || !timingSafeEqual(secretDigest(credential), relay.secretHash))
    return Effect.fail(problem(401, "Slack decision relay credential is invalid."));
  return Effect.succeed(relay);
}

function mapped(relay: SlackRelay, actor: SlackActor) {
  const person = relay.people[actor.user];
  const captain = relay.captains[actor.bot];
  if (actor.team !== relay.workspace || !person || !captain)
    return Effect.fail(problem(403, "This Slack account cannot review this proposal."));
  return Effect.succeed({ person, captain });
}

/**
 * The decision a relayed Slack account may read or answer, with the member it acts as. The checks
 * run in order: the relay is enabled, the credential matches, the Slack accounts are mapped, the
 * person is an active member, the decision is in scope, and the bot's captain recorded it on an
 * active project.
 */
export function relayedDecision(
  store: SlackDecisionStore,
  relay: SlackRelay | null,
  credential: string | undefined,
  reference: string,
  actor: SlackActor,
) {
  return Effect.gen(function* () {
    const admitted = yield* admit(relay, credential);
    const { person, captain } = yield* mapped(admitted, actor);
    const linked = yield* store.linkedMember(admitted.organisationId, person);
    if (!linked) return yield* Effect.fail(problem(403, "The linked member is unavailable."));
    const member = signedInAs(linked, admitted.roleSource);
    const decision = yield* store.decision(member, reference);
    if (
      decision.recordedByUserId !== captain ||
      !decision.recordedBy.available ||
      decision.recordedBy.kind !== "agent" ||
      decision.project.archived
    )
      return yield* Effect.fail(problem(404, "This bot does not own that chat proposal."));
    return { decision, member };
  });
}

/** The question card the relay returns, for a decision that is a chat question. */
export function questionCard(decision: DecisionDto) {
  const { identifier, title, why, status, choices, selectedOptionId, chatExpiresAt, version } =
    decision;
  return choices && chatExpiresAt
    ? Effect.succeed({
        identifier,
        title,
        why,
        status,
        choices,
        selectedOptionId,
        chatExpiresAt,
        version,
        canAnswer: decision.canAnswer && Date.parse(chatExpiresAt) > Date.now(),
      })
    : Effect.fail(problem(404, "This decision is not a chat question."));
}

/** The trusted change a Slack answer makes: its status, option and the Slack message as evidence. */
export function slackAnswerChange(answer: SlackAnswer): DecisionChange {
  return {
    status: answer.status,
    version: answer.version,
    selectedOptionId: answer.selectedOptionId,
    chatAnswerSource: {
      kind: "slackMessage",
      reference: `https://app.slack.com/archives/${answer.channel}/p${answer.message.replace(".", "")}`,
    },
  };
}

export function readSlackQuestion(
  store: SlackDecisionStore,
  relay: SlackRelay | null,
  credential: string | undefined,
  reference: string,
  actor: SlackActor,
) {
  return relayedDecision(store, relay, credential, reference, actor).pipe(
    Effect.flatMap(({ decision }) => questionCard(decision)),
  );
}

export function answerSlackQuestion(
  store: SlackDecisionStore,
  relay: SlackRelay | null,
  credential: string | undefined,
  reference: string,
  answer: SlackAnswer,
) {
  return Effect.gen(function* () {
    const { decision, member } = yield* relayedDecision(
      store,
      relay,
      credential,
      reference,
      answer,
    );
    const result = yield* store.answer(member, decision.id, slackAnswerChange(answer));
    return yield* questionCard(result);
  });
}
