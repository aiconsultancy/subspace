import { Effect } from "effect";
import { approvalTarget, resolveChoice, validateChoices } from "../../decision-choices";
import { type AnswerRoute, resolveAnswerProvenance } from "../../decision-provenance";
import type { DecisionEdit, StatusChange } from "../../decisions";
import { type Member, memberKind } from "../../identity";
import { problem } from "../../problems";
import type { ApprovalProgress } from "../../human-approval-rules";
import {
  canReadDecisionApproval,
  carriesAnswer,
  decisionActionPolicyWith,
  decisionMissingWith,
  requireDecisionAnswerWith,
  mayReassignDecision,
  mayWithdrawDecision,
} from "../decision-access/policy";
import { decisionNotFound, type DecisionRecord } from "../decision-reads/contract";
import type { DecisionWriteStore } from "./contract";
import { auditDecision, saveRevision } from "./revisions";
import { chatExpiry, statusFields } from "./answer-fields";
import {
  notifyDecision,
  primaryIssueForProposal,
  replaceIssueLinks,
  validateAssignee,
} from "./proposal-routing";
import { predecessor, supersede } from "./supersession";

export type DecisionChange = typeof DecisionEdit.Type | typeof StatusChange.Type;

/** The routes a caller of `changeDecisionWith` states. The Slack relay has its own entry point. */
export type CallerAnswerRoute = Exclude<AnswerRoute, { readonly channel: "slack" }>;

type Withdrawal = typeof StatusChange.Type & { readonly status: "withdrawn" };
/** An edit carries no status, so a status change cannot pass as one and skip its route. */
type Edit = typeof DecisionEdit.Type & { readonly status?: never };

/**
 * A decision change and how it arrived: an edit or a withdrawal alone, or a status change with the
 * route its answer came by. The server code serving that route states it; never pass a value
 * decoded from a request body.
 */
export type DecisionChangeArgs =
  | readonly [input: Edit | Withdrawal]
  | readonly [input: typeof StatusChange.Type, route: CallerAnswerRoute];

type RoutedChange =
  | { readonly input: Edit | Withdrawal; readonly route?: undefined }
  | { readonly input: typeof StatusChange.Type; readonly route: AnswerRoute };

/** Edits, answers or withdraws a decision. */
export function changeDecisionWith(
  store: DecisionWriteStore,
  member: Member,
  reference: string,
  ...change: DecisionChangeArgs
) {
  return changeDecisionAs(
    store,
    member,
    reference,
    change.length === 2 ? { input: change[0], route: change[1] } : { input: change[0] },
  );
}

/**
 * Answers a decision through the Slack relay, for the person the relay links to a Slack user. Only
 * the relay stores call this. It acts as that person's current record, accepts a Slack message as
 * the chat answer source and records the `slack` channel.
 */
export function relaySlackAnswerWith(
  store: DecisionWriteStore,
  member: Member,
  reference: string,
  answer: typeof StatusChange.Type,
) {
  return changeDecisionAs(store, member, reference, { input: answer, route: { channel: "slack" } });
}

function changeDecisionAs(
  store: DecisionWriteStore,
  member: Member,
  reference: string,
  change: RoutedChange,
) {
  const { input } = change;
  // Only relaySlackAnswerWith states the slack route: callers state a CallerAnswerRoute.
  const slackRelay = change.route?.channel === "slack";
  return Effect.gen(function* () {
    yield* store.lockIssues();
    const joined = yield* store.decision(reference);
    if (!joined) return yield* decisionMissingWith(store.authorisation, member, decisionNotFound);
    const writer = yield* store.authorisation.requireProjectWrite(member, joined.project);
    const actor = slackRelay ? yield* store.authorisation.currentActor(writer) : writer;
    if (slackRelay && actor.agentRank)
      return yield* Effect.fail(problem(403, "The linked member is unavailable."));
    const prior = joined.decision;
    const { id } = prior;
    if (member.agentRank && prior.recordedById !== member.id)
      return yield* Effect.fail(problem(403, "Agents can change decisions they recorded."));
    if (
      "chatAnswerSource" in input &&
      input.chatAnswerSource?.kind === "slackMessage" &&
      !slackRelay
    )
      return yield* Effect.fail(problem(403, "Submit Slack answers through the Slack relay."));
    if (
      "customAnswer" in input &&
      input.customAnswer !== undefined &&
      change.route &&
      change.route.channel !== "decisions"
    )
      return yield* Effect.fail(problem(403, "Submit alternative answers directly in Decisions."));
    let status = "status" in input ? input.status : undefined;
    let progress: ApprovalProgress | null = null;
    const approval = approvalTarget(prior.choices);
    if (
      approval &&
      !(yield* canReadDecisionApproval(
        store.approvals,
        yield* store.authorisation.scoped(actor),
        prior.choices,
      ))
    )
      return yield* Effect.fail(problem(404, "Decision not found."));
    if (input.version !== undefined && input.version !== prior.version)
      return yield* Effect.fail(problem(409, "The decision version is stale.", prior.version));
    if (prior.status !== "proposed" || joined.project.archivedAt)
      return yield* Effect.fail(
        problem(409, "Only proposed decisions on active projects can be changed.", prior.version),
      );
    if ("withdrawalReason" in input && status !== "withdrawn")
      return yield* Effect.fail(problem(400, "A withdrawal reason belongs to a withdrawal."));
    if ("status" in input && input.status === "withdrawn") {
      if (!mayWithdrawDecision(actor, prior))
        return yield* Effect.fail(
          problem(
            403,
            "Only the recording officer or an administrator can withdraw this proposal.",
          ),
        );
      if (input.version !== prior.version)
        return yield* Effect.fail(
          problem(409, "Read the current proposal before withdrawing it.", prior.version),
        );
      const reason = input.withdrawalReason?.trim();
      if (!reason || carriesAnswer(input))
        return yield* Effect.fail(problem(400, "Withdraw with a reason and the current version."));
      const now = new Date();
      yield* saveRevision(store, actor, id, [], true);
      yield* store.updateDecision(id, {
        status,
        withdrawalReason: reason,
        withdrawnAt: now,
        withdrawnByUserId: actor.id,
        version: prior.version + 1,
      });
      const result = yield* store.detail(id);
      yield* saveRevision(store, actor, id, ["status", "withdrawalReason"]);
      yield* auditDecision(store, result, "decisionStatusChanged", {
        before: prior.status,
        after: status,
      });
      yield* notifyDecision(store, id, yield* store.linkedIssueIds(id), "decision.status-changed");
      return result;
    }
    if (status && !prior.choices && prior.humanResponseRequired && input.version !== prior.version)
      return yield* Effect.fail(
        problem(409, "Read the current proposal before answering.", prior.version),
      );
    if (status) {
      const policy = yield* decisionActionPolicyWith(
        store.authorisation,
        actor,
        yield* store.authorisation.scoped(actor),
      );
      progress = yield* requireDecisionAnswerWith(
        store.approvals,
        actor,
        policy,
        prior,
        joined.project,
        {
          approving: status === "accepted",
          ruleVersion: "approvalRuleVersion" in input ? input.approvalRuleVersion : undefined,
        },
      );
    }
    // Only a status change comes with a route, so every answer has one. A withdrawal is no answer.
    const provenance =
      change.route && input.status !== undefined && input.status !== "withdrawn"
        ? yield* resolveAnswerProvenance(actor, change.route)
        : null;
    let resolution: Partial<
      Pick<
        DecisionRecord,
        "customAnswer" | "selectedOptionId" | "chatAnswerSource" | "answerNotes" | "choices"
      >
    > =
      input.status !== undefined && input.status !== "withdrawn"
        ? yield* resolveChoice(
            prior,
            { ...input, status: input.status },
            memberKind(member) === "agent",
            new Date(),
          )
        : {};
    const vote = progress ? status : undefined;
    if (progress && status === "accepted") {
      if (resolution.answerNotes)
        return yield* Effect.fail(problem(400, "Send approval feedback with Request changes."));
      progress = { ...progress, approvedBy: [...progress.approvedBy, actor.id] };
      if (progress.mode === "all" && progress.approvedBy.length < progress.approvers.length) {
        status = undefined;
        resolution = {};
      }
    }
    const {
      version: _version,
      issueIds,
      primaryIssueId: requestedPrimaryIssueId,
      chatAnswerWindowMinutes,
      ...fields
    } = "status" in input ? {} : input;
    const editingAssignment =
      fields.assigneeId !== undefined ||
      issueIds !== undefined ||
      requestedPrimaryIssueId !== undefined;
    const existingLinks = editingAssignment ? yield* store.linkedIssueIds(id) : [];
    const linkedPrimary =
      prior.primaryIssueId && existingLinks.includes(prior.primaryIssueId)
        ? yield* store.issue(prior.primaryIssueId)
        : undefined;
    const currentPrimary = linkedPrimary?.projectId === prior.projectId ? linkedPrimary : undefined;
    if (fields.assigneeId !== undefined) {
      if (input.version !== prior.version)
        return yield* Effect.fail(
          problem(409, "Read the current proposal before reassigning it.", prior.version),
        );
      if (!mayReassignDecision(actor, prior, joined.project.leadId, currentPrimary?.ownerId))
        return yield* Effect.fail(problem(403, "You cannot reassign this proposal."));
      yield* validateAssignee(store, actor, joined.project, fields.assigneeId);
    }
    const ids = [...new Set((issueIds ?? existingLinks).map((issue) => issue.toLowerCase()))];
    if (currentPrimary && issueIds && !ids.includes(currentPrimary.id))
      return yield* Effect.fail(problem(400, "Keep the primary issue linked to this decision."));
    if (requestedPrimaryIssueId && (approval || currentPrimary))
      return yield* Effect.fail(
        problem(
          400,
          "Choose a primary issue for an ordinary proposal without an active primary issue.",
        ),
      );
    let primaryIssueId: string | null | undefined =
      issueIds && prior.primaryIssueId && !currentPrimary ? null : undefined;
    let defaultAssigneeId: string | undefined;
    if (!approval && !currentPrimary && (requestedPrimaryIssueId || issueIds?.length)) {
      const recorder =
        prior.recordedById === actor.id ? actor : yield* store.approvals.member(prior.recordedById);
      const wasAssigned = !!prior.assigneeId || (yield* store.hasAssignmentRevision(id));
      const canChoosePrimary =
        mayReassignDecision(actor, prior, joined.project.leadId, null) ||
        (!!actor.agentRank && !wasAssigned);
      const retainedWork = existingLinks.some((issue) => ids.includes(issue));
      const needsRouting = recorder?.agentRank && !wasAssigned && !retainedWork;
      if (!canChoosePrimary && (requestedPrimaryIssueId || needsRouting))
        return yield* Effect.fail(
          problem(403, "You cannot set the primary issue of this proposal."),
        );
      if (canChoosePrimary && (requestedPrimaryIssueId || (recorder?.agentRank && !retainedWork))) {
        if (input.version !== prior.version)
          return yield* Effect.fail(
            problem(
              409,
              "Read the current proposal before linking its primary issue.",
              prior.version,
            ),
          );
        const primary = yield* primaryIssueForProposal(
          store,
          prior.projectId,
          ids,
          requestedPrimaryIssueId,
          !!recorder?.agentRank,
        );
        primaryIssueId = primary?.id;
        if (recorder?.agentRank && fields.assigneeId === undefined && !wasAssigned) {
          if (!primary?.ownerId)
            return yield* Effect.fail(problem(400, "Link an issue with a human owner."));
          yield* validateAssignee(store, actor, joined.project, primary.ownerId);
          defaultAssigneeId = primary.ownerId;
        }
      }
    }
    if (approvalTarget(fields.choices) || (approval && fields.choices))
      return yield* Effect.fail(
        problem(400, "Create a new proposal to change a document approval target."),
      );
    if (approval && issueIds && !issueIds.includes(approval.target.issueId))
      return yield* Effect.fail(
        problem(400, "Keep the work issue linked to the document approval."),
      );
    if (approval && chatAnswerWindowMinutes !== undefined)
      return yield* Effect.fail(problem(400, "Answer this document approval in Decisions."));
    if (fields.choices) {
      if (input.version !== prior.version)
        return yield* Effect.fail(
          problem(409, "Read the current proposal before editing its options.", prior.version),
        );
      yield* validateChoices(fields.choices);
    }
    if (
      chatAnswerWindowMinutes &&
      (prior.recordedById !== member.id || input.version !== prior.version)
    )
      return yield* Effect.fail(
        problem(
          409,
          "Only the recording captain can open a current proposal in chat.",
          prior.version,
        ),
      );
    const chatExpiresAt = yield* chatExpiry(
      member,
      chatAnswerWindowMinutes,
      !!(fields.choices ?? prior.choices),
    );
    const attribution =
      resolution.customAnswer || resolution.selectedOptionId
        ? {
            madeByType: "human" as const,
            madeByUserId: member.id,
            madeByAgentName: null,
            madeByAgentRank: null,
            madeByAgentModel: null,
          }
        : {};
    const changedFields = Object.keys(input).filter(
      (key) =>
        key !== "version" &&
        key !== "approvalRuleVersion" &&
        (key !== "answerNotes" || resolution.answerNotes),
    );
    if (vote && !status) changedFields.splice(0, changedFields.length, "approvalProgress");
    if (vote && status) changedFields.push("approvalProgress");
    if (resolution.customAnswer || resolution.selectedOptionId) changedFields.push("madeBy");
    if (primaryIssueId !== undefined && !requestedPrimaryIssueId)
      changedFields.push("primaryIssueId");
    if (defaultAssigneeId) changedFields.push("assigneeId");
    if (!changedFields.length)
      return yield* Effect.fail(problem(400, "Supply a decision field to change."));
    const targetId = fields.supersedesId === undefined ? prior.supersedesId : fields.supersedesId;
    const target =
      status === "accepted" || fields.supersedesId !== undefined
        ? yield* predecessor(store, member, prior.projectId, targetId, id)
        : null;
    yield* saveRevision(store, member, id, [], true);
    if (issueIds) yield* replaceIssueLinks(store, prior, issueIds, existingLinks);
    yield* store.updateDecision(id, {
      ...fields,
      primaryIssueId,
      assigneeId: defaultAssigneeId ?? fields.assigneeId?.toLowerCase() ?? fields.assigneeId,
      humanResponseRequired: primaryIssueId || fields.assigneeId !== undefined ? true : undefined,
      ...(status
        ? { status, ...statusFields(status, member.id), answerProvenance: provenance }
        : {}),
      ...resolution,
      ...attribution,
      approvalProgress: "status" in input ? progress : undefined,
      chatExpiresAt,
      tags: fields.tags ? [...new Set(fields.tags)] : undefined,
      version: prior.version + 1,
    });
    if (status === "accepted" && target) yield* supersede(store, member, target, id);
    const result = yield* store.detail(id);
    yield* saveRevision(store, member, id, changedFields);
    yield* auditDecision(store, result, status ? "decisionStatusChanged" : "decisionUpdated", {
      fields: changedFields,
      ...(vote && progress ? { approvalVote: vote, ruleVersion: progress.ruleVersion } : {}),
      ...(provenance ? { answerProvenance: provenance } : {}),
    });
    // An issue that loses its link hears of it too.
    const links = issueIds ? [...ids, ...existingLinks] : yield* store.linkedIssueIds(id);
    yield* notifyDecision(
      store,
      id,
      links,
      status ? "decision.status-changed" : "decision.updated",
    );
    return result;
  });
}
