import { Effect } from "effect";
import { approvalTarget, resolveChoice } from "../../decision-choices";
import type { AnswerChange } from "../../decision-answer-contract";
import { approvalType } from "../../document-approval-policy";
import { resolveAnswerProvenance } from "../../decision-provenance";
import { isAdministrator, type Member } from "../../identity";
import { problem } from "../../problems";
import {
  canReadDecisionApproval,
  currentApprovalDocument,
  decisionActionPolicyWith,
  decisionMissingWith,
  hasAnswer,
  mayChangeAnswer,
} from "../decision-access/policy";
import { decisionNotFound, type DecisionRecord } from "../decision-reads/contract";
import { requireProjectContributor } from "../initiative-access/policy";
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
    if (!mayChangeAnswer(actor, prior, project))
      return yield* Effect.fail(
        problem(
          403,
          "Only the project lead, an administrator or the assignee can change this answer.",
        ),
      );
    const policy = yield* store.authorisation.scoped(actor);
    if (project.initiativeId || !isAdministrator(actor))
      yield* requireProjectContributor(
        yield* decisionActionPolicyWith(store.authorisation, actor, policy),
        project,
      );
    if (!(yield* canReadDecisionApproval(store.approvals, policy, prior.choices)))
      return yield* Effect.fail(problem(404, "Decision not found."));
    if (input.version !== prior.version)
      return yield* Effect.fail(problem(409, "The decision version is stale.", prior.version));
    if (!hasAnswer(prior.status) || project.archivedAt)
      return yield* Effect.fail(
        problem(
          409,
          "Only answered decisions on active projects can have their answer changed.",
          prior.version,
        ),
      );

    const { id } = prior;
    const { status, reason } = input;
    const now = new Date();
    const choices = clearRevisionNotes(prior.choices);
    if (input.chatAnswerSource?.kind === "slackMessage")
      return yield* Effect.fail(problem(403, "Submit Slack answers through the Slack relay."));
    if (
      status === "proposed" &&
      (input.selectedOptionId ||
        input.chatAnswerSource ||
        input.revisionNotes !== undefined ||
        input.answerNotes !== undefined)
    )
      return yield* Effect.fail(
        problem(400, "Reopen the decision with a reason and the current version."),
      );

    const approval = approvalTarget(choices);
    if (approval && status !== "proposed") {
      const document = yield* currentApprovalDocument(store.approvals, project.id, approval);
      if (
        input.approvalRuleVersion !== undefined &&
        input.approvalRuleVersion !==
          project.humanApprovalRules[approvalType(document)]?.ruleVersion
      )
        return yield* Effect.fail(
          problem(
            409,
            "The approval rule changed. Read the current decision before voting.",
            prior.version,
          ),
        );
      if (
        status === "accepted" &&
        approval.field === "designApproval" &&
        project.requiredHumanApprovalTypes.includes("design") &&
        !(yield* store.approvals.hasDesignEvidence(approval.target, true))
      )
        return yield* Effect.fail(
          problem(409, "Embed a ready screenshot in the current frontend Design revision."),
        );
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
      fromStatus: prior.status,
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
    const updated = yield* saveRevision(store, actor, id, ["answerChange", "status"]);
    yield* auditDecision(store, updated, "decision.answer-changed", {
      before: prior.status,
      after: status,
    });
    return yield* store.detail(id);
  });
}
