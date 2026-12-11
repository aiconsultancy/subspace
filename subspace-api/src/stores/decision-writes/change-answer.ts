import { Effect } from "effect";
import { approvalTarget, resolveChoice } from "../../decision-choices";
import type { AnswerChange } from "../../decision-answer-contract";
import { resolveAnswerProvenance } from "../../decision-provenance";
import { type Member } from "../../identity";
import { problem } from "../../problems";
import {
  canReadDecisionApproval,
  carriesAnswer,
  decisionActionPolicyWith,
  decisionMissingWith,
  requireAnswerChangeWith,
  requireApprovalRule,
  requireCurrentApproval,
  requireDecisionContributor,
} from "../decision-access/policy";
import { decisionNotFound, type DecisionRecord } from "../decision-reads/contract";
import type { DecisionWriteStore } from "./contract";
import { auditDecision, predecessor, saveRevision, statusFields, supersede } from "./shared";

function clearRevisionNotes(choices: DecisionRecord["choices"]) {
  if (!choices) return null;
  const approval = approvalTarget(choices);
  if (!approval?.target.revisionNotes) return choices;
  const { revisionNotes: _notes, ...target } = approval.target;
  return { ...choices, [approval.field]: target };
}

const labelFor = (choices: DecisionRecord["choices"], id: string | null) =>
  choices?.options.find((option) => option.id === id)?.label ?? null;

export function changeAnswerWith(
  store: DecisionWriteStore,
  member: Member,
  reference: string,
  input: typeof AnswerChange.Type,
) {
  return Effect.gen(function* () {
    if (member.agentRank)
      return yield* Effect.fail(problem(403, "A person must change this decision's answer."));
    yield* store.lockIssues();
    const joined = yield* store.decision(reference);
    if (!joined) return yield* decisionMissingWith(store.authorisation, member, decisionNotFound);
    const { decision: prior, project } = joined;
    const actor = yield* store.authorisation.currentActor(member);
    const policy = yield* store.authorisation.scoped(actor);
    const actionPolicy = yield* decisionActionPolicyWith(store.authorisation, actor, policy);
    const fromStatus = yield* requireAnswerChangeWith(
      actor,
      prior,
      project,
      yield* canReadDecisionApproval(store.approvals, policy, prior.choices),
      requireDecisionContributor(actor, actionPolicy, project),
      input.version,
    );

    const { id } = prior;
    const { status, reason } = input;
    const now = new Date();
    const choices = clearRevisionNotes(prior.choices);
    if (input.chatAnswerSource?.kind === "slackMessage")
      return yield* Effect.fail(problem(403, "Submit Slack answers through the Slack relay."));
    if (status === "proposed" && carriesAnswer(input))
      return yield* Effect.fail(
        problem(400, "Reopen the decision with a reason and the current version."),
      );

    const approval = approvalTarget(choices);
    if (approval && status === "accepted") {
      yield* requireCurrentApproval(store.approvals, project, approval, {
        approving: true,
        ruleVersion: input.approvalRuleVersion,
        decisionVersion: prior.version,
      });
    } else if (approval && status === "rejected" && input.approvalRuleVersion !== undefined) {
      // A readable historical approval can be rejected after the document has advanced.
      const document = yield* store.approvals.documentType(approval.target);
      yield* requireApprovalRule(project, document, {
        ruleVersion: input.approvalRuleVersion,
        decisionVersion: prior.version,
      });
    }

    const resolution: Pick<
      Partial<DecisionRecord>,
      "selectedOptionId" | "chatAnswerSource" | "answerNotes" | "choices"
    > = status === "proposed"
      ? {}
      : yield* resolveChoice({ ...prior, choices }, { ...input, status }, false, now);
    const nextChoices = resolution.choices ?? choices;
    const selectedOptionId = resolution.selectedOptionId ?? null;
    const answerNotes = resolution.answerNotes ?? null;

    const target =
      status === "accepted" && prior.status === "rejected"
        ? yield* predecessor(store, actor, project.id, prior.supersedesId, id)
        : null;
    const restore =
      status !== "accepted" && prior.status === "accepted" && prior.supersedesId
        ? (yield* store.decision(prior.supersedesId, project.id))?.decision
        : undefined;

    yield* saveRevision(store, actor, id, [], true);
    yield* store.updateDecision(id, {
      status,
      ...statusFields(status, actor.id),
      choices: nextChoices,
      selectedOptionId,
      answerNotes,
      answerProvenance:
        status === "proposed"
          ? null
          : yield* resolveAnswerProvenance(actor, { channel: "decisions" }),
      chatAnswerSource: resolution.chatAnswerSource ?? null,
      chatExpiresAt: status === "proposed" ? null : undefined,
      approvalProgress: null,
      version: prior.version + 1,
    });
    if (target) yield* supersede(store, actor, target, id);
    if (restore?.status === "superseded" && restore.supersededById === id) {
      yield* saveRevision(store, actor, restore.id, [], true);
      yield* store.updateDecision(restore.id, {
        status: "accepted",
        supersededById: null,
        version: restore.version + 1,
      });
      const restored = yield* saveRevision(store, actor, restore.id, ["status", "supersededById"]);
      yield* auditDecision(store, restored, "decisionStatusChanged", {
        before: "superseded",
        after: "accepted",
      });
    }
    yield* store.insertAnswerChange({
      decisionId: id,
      fromStatus,
      fromOptionId: prior.selectedOptionId,
      fromOptionLabel: labelFor(prior.choices, prior.selectedOptionId),
      fromAnswerNotes: prior.answerNotes,
      toStatus: status,
      toOptionId: selectedOptionId,
      toOptionLabel: labelFor(nextChoices, selectedOptionId),
      toAnswerNotes: answerNotes,
      reason,
      changedByUserId: actor.id,
      changedAt: now,
      decisionVersion: prior.version + 1,
    });
    const changedFields = ["answerChange"];
    if (fromStatus !== status) changedFields.push("status");
    if (prior.selectedOptionId !== selectedOptionId) changedFields.push("selectedOptionId");
    if (prior.answerNotes !== answerNotes) changedFields.push("answerNotes");
    const updated = yield* saveRevision(store, actor, id, changedFields);
    yield* auditDecision(store, updated, "decision.answer-changed", {
      before: prior.status,
      after: status,
    });
    return yield* store.detail(id);
  });
}
