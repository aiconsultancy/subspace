import type { ApprovalProgress } from "../../human-approval-rules";
import { Effect } from "effect";
import { approvalTarget, resolveChoice, validateChoices } from "../../decision-choices";
import { approveDesign, approveDocument, requestDesignChanges } from "../../decision-constants";
import { type AnswerRoute, resolveAnswerProvenance } from "../../decision-provenance";
import type { DecisionEdit, NewDecision, StatusChange } from "../../decisions";
import { isAdministrator, type Member, memberKind } from "../../identity";
import { problem } from "../../problems";
import { isUuid, today } from "../../validation";
import {
  currentApprovalDocument,
  canReadDecisionApproval,
  decisionActionPolicyWith,
  decisionMissingWith,
  requireDecisionAnswerWith,
  mayReassignDecision,
  mayWithdrawDecision,
} from "../decision-access/policy";
import {
  type DecisionDto,
  decisionMember,
  decisionNotFound,
  type DecisionRecord,
} from "../decision-reads/contract";
import { requireProjectContributor } from "../initiative-access/policy";
import type { DecisionWriteStore, EarlierApproval, ProjectRow } from "./contract";

export type NewDecisionInput = typeof NewDecision.Type;
export type DecisionChange = typeof DecisionEdit.Type | typeof StatusChange.Type;

function statusFields(status: DecisionRecord["status"], userId: string) {
  return {
    acceptedAt: status === "accepted" ? new Date() : null,
    acceptedByUserId: status === "accepted" ? userId : null,
    rejectedAt: status === "rejected" ? new Date() : null,
    rejectedByUserId: status === "rejected" ? userId : null,
  };
}

function auditDecision(
  store: DecisionWriteStore,
  decision: DecisionDto,
  action: string,
  changes: Record<string, unknown>,
) {
  return store.audit({
    action,
    entityType: "Decision",
    entityId: decision.id,
    projectId: decision.projectId,
    summary: "Changed a project decision.",
    changes,
  });
}

function saveRevision(
  store: DecisionWriteStore,
  member: Member,
  decisionId: string,
  changedFields: string[],
  existing = false,
) {
  return Effect.gen(function* () {
    const snapshot = yield* store.snapshot(decisionId);
    yield* store.insertRevision({
      id: snapshot.revisionNumber === 1 ? decisionId : undefined,
      decisionId,
      number: snapshot.revisionNumber,
      snapshot,
      savedBy: existing ? snapshot.recordedBy : decisionMember(member),
      savedAt: new Date(snapshot.updatedAt),
      changedFields,
    });
    return snapshot;
  });
}

function replaceIssueLinks(
  store: DecisionWriteStore,
  record: DecisionRecord,
  issueIds: readonly string[],
  existingLinks: readonly string[] = [],
) {
  return Effect.gen(function* () {
    const ids = [...new Set(issueIds.map((issue) => issue.toLowerCase()))];
    for (const issueId of ids) {
      if (existingLinks.includes(issueId)) continue;
      const issue = yield* store.issue(issueId);
      if (!issue) return yield* Effect.fail(problem(404, "Issue not found."));
      if (issue.projectId !== record.projectId)
        return yield* Effect.fail(problem(400, "Decision issues must belong to its project."));
    }
    // The edit replaces the caller's visible links. Keep links outside that scope.
    const added = ids.filter((id) => !existingLinks.includes(id));
    const removed = existingLinks.filter((id) => !ids.includes(id));
    yield* store.editLinks(record.id, added, removed);
    return ids;
  });
}

function predecessor(
  store: DecisionWriteStore,
  member: Member,
  projectId: string,
  targetId?: string | null,
  self?: string,
) {
  return Effect.gen(function* () {
    if (!targetId) return null;
    if (self && targetId === self)
      return yield* Effect.fail(problem(400, "A decision cannot supersede itself."));
    const found = yield* store.decision(targetId, projectId);
    if (!found)
      return yield* decisionMissingWith(
        store.authorisation,
        member,
        "The decision to supersede was not found in this project.",
      );
    if (found.decision.status !== "accepted" || found.decision.supersededById)
      return yield* Effect.fail(problem(409, "Choose a current accepted decision to supersede."));
    return found.decision;
  });
}

function supersede(
  store: DecisionWriteStore,
  member: Member,
  target: DecisionRecord,
  replacementId: string | null,
) {
  return Effect.gen(function* () {
    yield* saveRevision(store, member, target.id, [], true);
    yield* store.updateDecision(target.id, {
      status: "superseded",
      supersededById: replacementId,
      version: target.version + 1,
    });
    const updated = yield* saveRevision(
      store,
      member,
      target.id,
      replacementId ? ["status", "supersededById"] : ["status"],
    );
    yield* auditDecision(store, updated, "decisionSuperseded", {
      supersededById: replacementId,
    });
  });
}

/**
 * Supersedes the proposed approvals that name these issues. With `older`, only the approvals of
 * an earlier revision of that document. The caller's transaction supplies the atomicity.
 */
export function supersedePendingApprovalsWith(
  store: DecisionWriteStore,
  member: Member,
  projectId: string,
  issueIds: readonly string[],
  older?: EarlierApproval,
  replacementId: string | null = null,
) {
  return Effect.gen(function* () {
    const earlier = yield* store.pendingApprovals(projectId, issueIds, older);
    for (const prior of earlier) yield* supersede(store, member, prior, replacementId);
  });
}

function notifyDecision(
  store: DecisionWriteStore,
  decisionId: string,
  issueIds: readonly string[],
  kind: string,
) {
  return Effect.forEach(
    new Set(issueIds),
    (issueId) =>
      Effect.gen(function* () {
        yield* store.touchIssue(issueId);
        yield* store.recordActivity(issueId, kind, { decisionId });
      }),
    { discard: true },
  );
}

function resolveMaker(store: DecisionWriteStore, member: Member, input: NewDecisionInput) {
  return Effect.gen(function* () {
    const madeByType = input.madeByType ?? memberKind(member);
    if (madeByType === "human") {
      if (input.madeByAgentName || input.madeByAgentRank || input.madeByAgentModel)
        return yield* Effect.fail(problem(400, "Remove agent provenance from a human decision."));
      const id = input.madeByUserId ?? (!input.madeByType && !member.agentRank ? member.id : null);
      const needsEvidence =
        input.madeByType !== undefined || id !== member.id || member.agentRank !== null;
      if (!id || (needsEvidence && (!input.evidenceKind || !input.evidenceReference?.trim())))
        return yield* Effect.fail(
          problem(400, "A human decision needs a human maker, an evidence kind and reference."),
        );
      const maker = yield* store.humanMaker(id);
      if (!maker)
        return yield* Effect.fail(problem(400, "Choose an existing human user as the maker."));
      if (input.evidenceKind === "subspaceComment") {
        const reference = input.evidenceReference;
        const comment =
          reference && isUuid(reference) ? yield* store.subspaceComment(reference, id) : undefined;
        if (!comment)
          return yield* Effect.fail(
            problem(
              400,
              "Use the ID of an undeleted comment written by the decision's human maker.",
            ),
          );
      }
      return { madeByType, madeByUserId: id };
    }

    if (!member.agentRank)
      return yield* Effect.fail(
        problem(
          403,
          "Decision provenance rule 3: humans cannot record agent decisions. Ask the agent to record its own decision.",
        ),
      );
    if (input.madeByUserId)
      return yield* Effect.fail(
        problem(400, "Do not supply madeByUserId for an agent decision; the server resolves it."),
      );
    const relayed = member.relayedCrew;
    const rank = input.madeByAgentRank ?? (relayed ? "crew" : member.agentRank);
    const relay = rank === "crew" && (input.madeByAgentRank === "crew" || relayed != null);
    if (relay && member.agentRank !== "captain" && member.agentRank !== "rearAdmiral")
      return yield* Effect.fail(
        problem(
          403,
          "Decision provenance rule 3 (crew): only a registered captain or rear admiral may record a crew decision. Ask a registered agent to relay it.",
        ),
      );
    const name = input.madeByAgentName ?? (relay ? relayed?.name : member.displayName);
    const model = input.madeByAgentModel ?? (relay ? relayed?.model : member.agentModel);
    if (
      !name ||
      !model ||
      (input.madeByType &&
        !relay &&
        (!input.madeByAgentName || !input.madeByAgentModel || !input.madeByAgentRank))
    )
      return yield* Effect.fail(problem(400, "Supply the agent maker's name, rank and model."));
    if (
      !relay &&
      (rank !== member.agentRank || name.toLowerCase() !== member.displayName.toLowerCase())
    )
      return yield* Effect.fail(
        problem(403, "Use your own registered agent name and rank when recording your decision."),
      );
    return {
      madeByType,
      madeByUserId: relay ? null : member.id,
      madeByAgentName: name,
      madeByAgentRank: rank,
      madeByAgentModel: model,
    };
  });
}

function chatExpiry(member: Member, minutes: number | undefined, hasChoices: boolean) {
  return Effect.gen(function* () {
    if (!minutes) return undefined;
    if (member.agentRank !== "captain")
      return yield* Effect.fail(problem(403, "Only a captain can open a chat answer window."));
    if (!hasChoices)
      return yield* Effect.fail(problem(400, "A chat question needs selectable options."));
    return new Date(Date.now() + minutes * 60_000);
  });
}

function validateAssignee(
  store: DecisionWriteStore,
  actor: Member,
  project: Pick<ProjectRow, "id" | "initiativeId">,
  assigneeId: string | null | undefined,
) {
  return Effect.gen(function* () {
    if (!assigneeId) return;
    const person = yield* store.approvals.member(assigneeId);
    if (!person?.active || person.agentRank)
      return yield* Effect.fail(
        problem(400, "Choose an active human who can answer in this project."),
      );
    if ((yield* store.authorisation.mode(actor)) === "scoped") {
      const candidate = person.tokenRole ? { ...person, role: person.tokenRole } : person;
      const scope = yield* store.authorisation.load(candidate, undefined, "scoped");
      if (project.initiativeId || !isAdministrator(candidate)) {
        const eligible = yield* Effect.result(requireProjectContributor(scope, project));
        if (eligible._tag === "Failure")
          return yield* Effect.fail(
            problem(400, "Choose an active human who can answer in this project."),
          );
      }
    }
  });
}

function primaryIssueForProposal(
  store: DecisionWriteStore,
  projectId: string,
  ids: readonly string[],
  explicit: string | null | undefined,
  recordedByAgent: boolean,
) {
  return Effect.gen(function* () {
    const id = explicit?.toLowerCase() ?? (recordedByAgent && ids.length === 1 ? ids[0] : null);
    if (id && !ids.includes(id))
      return yield* Effect.fail(problem(400, "Choose a linked primary issue."));
    if (recordedByAgent && ids.length > 1 && !id)
      return yield* Effect.fail(problem(400, "Choose the primary work issue for this proposal."));
    if (!id) return null;
    const issue = yield* store.issue(id);
    if (!issue) return yield* Effect.fail(problem(404, "Issue not found."));
    if (issue.projectId !== projectId)
      return yield* Effect.fail(problem(400, "Decision issues must belong to its project."));
    return issue;
  });
}

function initialAssignment(
  store: DecisionWriteStore,
  member: Member,
  project: Pick<ProjectRow, "id" | "initiativeId">,
  fields: Pick<NewDecisionInput, "assigneeId" | "primaryIssueId">,
  links: readonly string[],
  ordinaryProposal: boolean,
) {
  return Effect.gen(function* () {
    const ids = [...new Set(links.map((id) => id.toLowerCase()))];
    if (!ordinaryProposal) {
      if (fields.primaryIssueId || fields.assigneeId)
        return yield* Effect.fail(problem(400, "Only ordinary proposals have an assignment."));
      return {};
    }
    const primary = yield* primaryIssueForProposal(
      store,
      project.id,
      ids,
      fields.primaryIssueId,
      !!member.agentRank,
    );
    const assigneeId = member.agentRank && primary ? primary.ownerId : fields.assigneeId;
    if (member.agentRank && (fields.assigneeId !== undefined || (primary && !assigneeId)))
      return yield* Effect.fail(
        problem(400, "Link an issue with a human owner and let the API assign the decision."),
      );
    yield* validateAssignee(store, member, project, assigneeId);
    return { primaryIssueId: primary?.id ?? null, assigneeId, humanResponseRequired: true };
  });
}

export function createDecisionWith(
  store: DecisionWriteStore,
  member: Member,
  input: NewDecisionInput,
) {
  return Effect.gen(function* () {
    yield* store.lockIssues();
    const { issueIds, chatAnswerWindowMinutes, primaryIssueId, assigneeId, ...fields } = input;
    const provenance = yield* resolveMaker(store, member, input);
    const project = yield* store.project(fields.projectId);
    if (!project) return yield* Effect.fail(problem(404, "Project not found."));
    yield* store.authorisation.requireProjectWrite(member, project);
    if (project.archivedAt)
      return yield* Effect.fail(problem(409, "Unarchive the project before logging decisions."));
    const status = fields.status ?? "proposed";
    if (fields.choices) {
      yield* validateChoices(fields.choices);
      if (status !== "proposed")
        return yield* Effect.fail(problem(400, "Create decisions with options as proposals."));
    }
    let choices = fields.choices;
    let linkedIssueIds = issueIds ?? [];
    const approval = approvalTarget(choices);
    if (choices && approval) {
      if (!member.agentRank)
        return yield* Effect.fail(
          problem(403, "An agent must submit a document for human approval."),
        );
      if (approval.target.revisionNotes !== undefined || chatAnswerWindowMinutes !== undefined) {
        return yield* Effect.fail(
          problem(
            400,
            "Answer a document approval in Decisions and enter feedback when requesting changes.",
          ),
        );
      }
      const { reference: documentReference } = yield* currentApprovalDocument(
        store.approvals,
        project.id,
        approval,
      );
      const existing = yield* store.existingApproval(project.id, approval.field, approval.target);
      if (existing) return yield* store.detail(existing.id);
      choices = {
        ...choices,
        [approval.field]: {
          ...approval.target,
          issueId: approval.target.issueId.toLowerCase(),
          documentId: approval.target.documentId.toLowerCase(),
          documentReference,
        },
      };
      linkedIssueIds = [...new Set([...linkedIssueIds, approval.target.issueId.toLowerCase()])];
    }
    const assignment = yield* initialAssignment(
      store,
      member,
      project,
      { primaryIssueId, assigneeId },
      linkedIssueIds,
      status === "proposed" && !approval,
    );
    const chatExpiresAt = yield* chatExpiry(member, chatAnswerWindowMinutes, !!choices);
    const target = yield* predecessor(store, member, project.id, fields.supersedesId);
    const number = project.nextDecisionNumber;
    if (number === 2_147_483_647)
      return yield* Effect.fail(problem(409, "This project has reached its decision limit."));
    yield* store.setNextDecisionNumber(project.id, number + 1);
    const row = yield* store.insertDecision({
      ...fields,
      ...assignment,
      choices,
      ...provenance,
      ...statusFields(status, member.id),
      organisationId: member.organisationId,
      recordedById: member.id,
      identifier: `D-${String(number).padStart(5, "0")}-${project.key}`,
      chatExpiresAt,
      tags: [...new Set(fields.tags)],
      status,
    });
    if (!row) return yield* Effect.fail(problem(500, "The decision could not be saved."));
    const targets = yield* replaceIssueLinks(store, row, linkedIssueIds);
    if (status === "accepted" && target) yield* supersede(store, member, target, row.id);
    if (approval)
      yield* supersedePendingApprovalsWith(
        store,
        member,
        row.projectId,
        [approval.target.issueId],
        { ...approval.target, field: approval.field },
        row.id,
      );
    const result = yield* store.detail(row.id);
    yield* saveRevision(store, member, row.id, ["created"]);
    yield* auditDecision(store, result, "decisionLogged", { status });
    yield* notifyDecision(store, row.id, targets, "decision.logged");
    return result;
  });
}

/** Proposes the approval of a document revision, or returns the decision that already names it. */
export function queueDocumentApprovalWith(
  store: DecisionWriteStore,
  member: Member,
  projectId: string,
  document: {
    id: string;
    issueId: string;
    reference: string;
    type: string;
    currentRevision: number;
  },
) {
  const design = document.type === "design";
  const field = design ? "designApproval" : "documentApproval";
  const approve = design ? approveDesign : approveDocument;
  return createDecisionWith(store, member, {
    projectId,
    title: `Approve ${document.reference} revision ${document.currentRevision}`,
    decision: `Review ${document.reference} revision ${document.currentRevision} before implementation.`,
    decidedOn: today(),
    choices: {
      [field]: {
        issueId: document.issueId,
        documentId: document.id,
        documentRevision: document.currentRevision,
      },
      options: [
        { id: approve, label: design ? "Approve design" : "Approve document" },
        { id: requestDesignChanges, label: "Request changes" },
      ],
      recommendedOptionId: approve,
    },
  });
}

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
      if (
        !reason ||
        input.selectedOptionId ||
        input.chatAnswerSource ||
        input.revisionNotes !== undefined ||
        input.answerNotes !== undefined
      )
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
      Pick<DecisionRecord, "selectedOptionId" | "chatAnswerSource" | "answerNotes" | "choices">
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
    const attribution = resolution.selectedOptionId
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
    if (resolution.selectedOptionId) changedFields.push("madeBy");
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
    const links = issueIds ?? (yield* store.linkedIssueIds(id));
    yield* notifyDecision(
      store,
      id,
      links,
      status ? "decision.status-changed" : "decision.updated",
    );
    return result;
  });
}
