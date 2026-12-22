import { Effect } from "effect";
import { approvalTarget, validateChoices } from "../../decision-choices";
import { approveDesign, approveDocument, requestDesignChanges } from "../../decision-constants";
import { type Member, memberKind } from "../../identity";
import { problem, problemTypes, typedProblem } from "../../problems";
import { isUuid, today } from "../../validation";
import { currentApprovalDocument } from "../decision-access/policy";
import type { DecisionWriteStore, NewDecisionInput, ProjectRow } from "./contract";
import { auditDecision, saveRevision } from "./revisions";
import { chatExpiry, statusFields } from "./answer-fields";
import {
  notifyDecision,
  primaryIssueForProposal,
  replaceIssueLinks,
  validateAssignee,
} from "./proposal-routing";
import { predecessor, supersede, supersedePendingApprovalsWith } from "./supersession";
import { type CreationRules, serviceRulesUnderLock, type WantedAssignee } from "./creation-rules";

export type { NewDecisionInput } from "./contract";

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

/**
 * The rules of `creation-rules.ts`, under the write lock: a service identity's, as it stands there
 * (`serviceRulesUnderLock`), or everyone else's.
 */
function creationRules(store: DecisionWriteStore, member: Member) {
  return member.service
    ? serviceRulesUnderLock(store, member)
    : Effect.succeed<CreationRules>({
        admit: () => Effect.void,
        maker: (input) => resolveMaker(store, member, input),
        assignee: (requested) => Effect.succeed({ requested }),
      });
}

function initialAssignment(
  store: DecisionWriteStore,
  member: Member,
  project: Pick<ProjectRow, "id" | "initiativeId">,
  fields: Pick<NewDecisionInput, "primaryIssueId">,
  { requested, fallback }: WantedAssignee,
  links: readonly string[],
  ordinaryProposal: boolean,
) {
  return Effect.gen(function* () {
    const ids = [...new Set(links.map((id) => id.toLowerCase()))];
    if (!ordinaryProposal) {
      if (fields.primaryIssueId || requested)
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
    const assigneeId = member.agentRank && primary ? primary.ownerId : (fallback ?? requested);
    if (member.agentRank && (requested !== undefined || (primary && !assigneeId)))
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
    const rules = yield* creationRules(store, member);
    yield* rules.admit(input);
    const { issueIds, chatAnswerWindowMinutes, primaryIssueId, assigneeId, ...fields } = input;
    const provenance = yield* rules.maker(input);
    const project = yield* store.project(fields.projectId);
    if (!project) return yield* Effect.fail(problem(404, "Project not found."));
    yield* store.authorisation.requireProjectWrite(member, project);
    if (project.archivedAt)
      return yield* Effect.fail(
        typedProblem(
          409,
          problemTypes.decisionProjectArchived,
          "Unarchive the project before logging decisions.",
        ),
      );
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
      { primaryIssueId },
      yield* rules.assignee(assigneeId, project),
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
