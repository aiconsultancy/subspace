import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { approvalTarget } from "../../decision-choices";
import { approvalType } from "../../document-approval-policy";
import type { ApprovalProgress } from "../../human-approval-rules";
import { isAdministrator, type Member } from "../../identity";
import { problem, problemTypes, typedProblem } from "../../problems";
import type { decisions, projects } from "../../schema";
import {
  requireProjectContributor,
  type initiativeAuthorisation,
  type InitiativePolicy,
} from "../initiative-access/policy";

type Proposal = Pick<
  typeof decisions.$inferSelect,
  | "status"
  | "version"
  | "choices"
  | "projectId"
  | "madeByType"
  | "recordedById"
  | "approvalProgress"
>;
type OwnedProposal = Proposal & {
  readonly assigneeId?: string | null;
  readonly humanResponseRequired?: boolean;
};
type Project = Pick<
  typeof projects.$inferSelect,
  | "id"
  | "initiativeId"
  | "archivedAt"
  | "humanApprovalApprovers"
  | "humanApprovalRules"
  | "requiredHumanApprovalTypes"
>;
type Actor = Pick<Member, "id" | "role" | "agentRank" | "source">;
type Target = NonNullable<ReturnType<typeof approvalTarget>>;
export type AnswerTarget = {
  readonly decisionId: string;
  readonly projectId: string;
  readonly approval: Target;
};

export type ApprovalAnswer = {
  readonly readable: boolean;
  readonly document: ApprovalDocument | undefined;
};
type Query<A, E = never> = Effect.Effect<A, EffectDrizzleQueryError | E>;

export type ApprovalDocument = {
  readonly reference: string;
  readonly type: string;
  readonly documentTypeId: string | null;
};

export type ApprovalReads = {
  readonly canReadTarget: (policy: InitiativePolicy, target: Target["target"]) => Query<boolean>;
  readonly currentDocument: (
    projectId: string,
    approval: Target,
  ) => Query<ApprovalDocument | undefined>;
  readonly isCandidate: (
    initiativeId: string | null,
    userId: string,
    projectId: string,
  ) => Query<boolean, ReturnType<typeof problem<404>>>;
  readonly documentType: (
    target: Target["target"],
  ) => Query<Pick<ApprovalDocument, "type" | "documentTypeId"> | undefined>;
  readonly member: (id: string) => Query<Member | undefined>;
  readonly hasDesignEvidence: (target: Target["target"], lockEvidence: boolean) => Query<boolean>;
};

export function decisionMissingWith(
  authorisation: ReturnType<typeof initiativeAuthorisation>,
  member: Member,
  detail: string,
) {
  return Effect.gen(function* () {
    const mode = yield* authorisation.mode(member);
    return yield* Effect.fail(
      mode === "scoped"
        ? problem(404, detail)
        : typedProblem(404, problemTypes.legacyDecisionMissing, detail),
    );
  });
}

export function decisionActionPolicyWith(
  authorisation: ReturnType<typeof initiativeAuthorisation>,
  member: Member,
  visible: InitiativePolicy | null,
) {
  return Effect.gen(function* () {
    if (visible || !isAdministrator(member)) return visible;
    const mode = yield* authorisation.mode(member);
    return mode === "scoped" ? yield* authorisation.load(member, undefined, mode) : null;
  });
}

export function requiredApproverWith(
  reads: Pick<ApprovalReads, "documentType" | "member">,
  decision: Proposal,
  project: Project,
  exposed: boolean,
) {
  return Effect.gen(function* () {
    const approval = approvalTarget(decision.choices);
    const named = project.humanApprovalApprovers;
    if (!exposed || !approval || decision.status !== "proposed" || !Object.keys(named).length)
      return undefined;
    const document = yield* reads.documentType(approval.target);
    if (!document) return undefined;
    const userId = named[approvalType(document)];
    return userId ? yield* reads.member(userId) : undefined;
  });
}

export function canReadDecisionApproval(
  reads: Pick<ApprovalReads, "canReadTarget">,
  policy: InitiativePolicy | null,
  choices: Proposal["choices"],
) {
  const approval = approvalTarget(choices);
  return policy && approval ? reads.canReadTarget(policy, approval.target) : Effect.succeed(true);
}

export function currentApprovalDocument(
  reads: Pick<ApprovalReads, "currentDocument">,
  projectId: string,
  approval: Target,
  answer?: ApprovalAnswer,
) {
  const document = answer
    ? Effect.succeed(answer.document)
    : reads.currentDocument(projectId, approval);
  return document.pipe(
    Effect.flatMap((current) =>
      current
        ? Effect.succeed(current)
        : Effect.fail(
            problem(
              409,
              approval.field === "designApproval"
                ? "Choose the current design revision on an active issue in this project."
                : "Choose the current document revision on an active issue in this project.",
            ),
          ),
    ),
  );
}

type ApprovalReply = { readonly approving: boolean; readonly ruleVersion?: string };
type ApprovalRuleCheck = { readonly ruleVersion?: string; readonly decisionVersion: number };
type ApprovalReviewer = { readonly member: Actor; readonly decision: Proposal };

export function requireApprovalRule(
  project: Project,
  document: Pick<ApprovalDocument, "type" | "documentTypeId"> | undefined,
  { ruleVersion, decisionVersion }: ApprovalRuleCheck,
) {
  const rule = document && project.humanApprovalRules[approvalType(document)];
  return ruleVersion !== undefined && ruleVersion !== rule?.ruleVersion
    ? Effect.fail(
        problem(
          409,
          "The approval rule changed. Read the current decision before voting.",
          decisionVersion,
        ),
      )
    : Effect.void;
}

export function requireCurrentApproval(
  reads: Pick<ApprovalReads, "currentDocument" | "hasDesignEvidence" | "isCandidate">,
  project: Project,
  approval: Target | undefined,
  options: ApprovalReply &
    ApprovalRuleCheck & { readonly reviewer?: ApprovalReviewer; readonly answer?: ApprovalAnswer },
) {
  return Effect.gen(function* () {
    const document = approval
      ? yield* currentApprovalDocument(reads, project.id, approval, options.answer)
      : undefined;
    yield* requireApprovalRule(project, document, options);
    const progress =
      document && options.reviewer
        ? yield* requireApprovalReviewer(reads, project, document, options.reviewer)
        : null;
    if (
      options.approving &&
      approval?.field === "designApproval" &&
      project.requiredHumanApprovalTypes.includes("design") &&
      !(yield* reads.hasDesignEvidence(approval.target, true))
    )
      return yield* Effect.fail(
        problem(409, "Embed a ready screenshot in the current frontend Design revision."),
      );
    return progress;
  });
}

export function carriesAnswer(input: {
  readonly customAnswer?: string;
  readonly selectedOptionId?: string;
  readonly chatAnswerSource?: object;
  readonly revisionNotes?: string;
  readonly answerNotes?: string;
}) {
  return (
    input.customAnswer !== undefined ||
    input.selectedOptionId !== undefined ||
    input.chatAnswerSource !== undefined ||
    input.revisionNotes !== undefined ||
    input.answerNotes !== undefined
  );
}

function currentProgress(
  decision: Proposal,
  project: Project,
  document: { type: string; documentTypeId: string | null },
): ApprovalProgress | null {
  const rule = project.humanApprovalRules[approvalType(document)];
  if (!rule?.ruleVersion) return null;
  if (decision.approvalProgress?.ruleVersion === rule.ruleVersion) return decision.approvalProgress;
  return { ...rule, ruleVersion: rule.ruleVersion, approvedBy: [] };
}

function requireApprovalReviewer(
  reads: Pick<ApprovalReads, "isCandidate">,
  project: Project,
  document: ApprovalDocument,
  { member, decision }: ApprovalReviewer,
) {
  return Effect.gen(function* () {
    const progress = currentProgress(decision, project, document);
    if (progress) {
      if (!progress.approvers.includes(member.id) || progress.approvedBy.includes(member.id))
        return yield* Effect.fail(
          problem(403, "Only a selected reviewer who has not voted can answer."),
        );
      const eligible = progress.mode === "all" ? progress.approvers : [member.id];
      for (const id of eligible) {
        if (!(yield* reads.isCandidate(project.initiativeId, id, project.id)))
          return yield* Effect.fail(problem(403, "The selected reviewer is unavailable."));
      }
    } else {
      const requiredUser = project.humanApprovalApprovers[approvalType(document)];
      if (
        requiredUser &&
        (member.id !== requiredUser ||
          !(yield* reads.isCandidate(project.initiativeId, requiredUser, project.id)))
      )
        return yield* Effect.fail(
          problem(403, "The project’s selected approver must resolve this decision."),
        );
    }
    return progress;
  });
}

export function approvalProgressWith(
  reads: Pick<ApprovalReads, "documentType">,
  decision: Proposal,
  project: Project,
  exposed: boolean,
) {
  return Effect.gen(function* () {
    const target = approvalTarget(decision.choices);
    if (!exposed || !target) return null;
    if (decision.status !== "proposed") return decision.approvalProgress;
    if (!Object.keys(project.humanApprovalRules).length) return null;
    const document = yield* reads.documentType(target.target);
    return document ? currentProgress(decision, project, document) : null;
  });
}

export function mayWithdrawDecision(member: Actor, decision: Pick<Proposal, "recordedById">) {
  return (
    isAdministrator(member) ||
    ((member.agentRank === "captain" || member.agentRank === "rearAdmiral") &&
      member.id === decision.recordedById)
  );
}

export function mayReassignDecision(
  member: Actor,
  decision: OwnedProposal,
  leadId: string,
  issueOwnerId: string | null | undefined,
) {
  return (
    !member.agentRank &&
    !approvalTarget(decision.choices) &&
    (isAdministrator(member) ||
      member.id === leadId ||
      member.id === issueOwnerId ||
      member.id === decision.assigneeId)
  );
}

function mayChangeAnswer(
  member: Actor,
  decision: Pick<OwnedProposal, "assigneeId">,
  project: { readonly leadId: string },
) {
  return (
    !member.agentRank &&
    (isAdministrator(member) || member.id === project.leadId || member.id === decision.assigneeId)
  );
}

export const hasAnswer = (status: string): status is "accepted" | "rejected" =>
  status === "accepted" || status === "rejected";

type Contribution = ReturnType<typeof requireProjectContributor>;

export function requireDecisionContributor(
  member: Actor,
  policy: InitiativePolicy | null,
  project: Project,
): Contribution {
  return !project.initiativeId && isAdministrator(member)
    ? Effect.succeed(undefined)
    : requireProjectContributor(policy, project);
}

export function requireAnswerChangeWith(
  member: Actor,
  decision: OwnedProposal,
  project: Project & { readonly leadId: string },
  exposed: boolean,
  contribution: Contribution,
  version?: number,
) {
  return Effect.gen(function* () {
    if (!mayChangeAnswer(member, decision, project))
      return yield* Effect.fail(
        problem(
          403,
          "Only the project lead, an administrator or the assignee can change this answer.",
        ),
      );
    yield* contribution;
    if (!exposed) return yield* Effect.fail(problem(404, "Decision not found."));
    if (version !== undefined && version !== decision.version)
      return yield* Effect.fail(problem(409, "The decision version is stale.", decision.version));
    if (!hasAnswer(decision.status) || project.archivedAt)
      return yield* Effect.fail(
        problem(
          409,
          "Only answered decisions on active projects can have their answer changed.",
          decision.version,
        ),
      );
    return decision.status;
  });
}

export function canChangeAnswerWith(
  member: Actor,
  decision: OwnedProposal,
  project: Project & { readonly leadId: string },
  exposed: boolean,
  contribution: Contribution,
) {
  return requireAnswerChangeWith(member, decision, project, exposed, contribution).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  );
}

/** Use the same answer rules for the client's canAnswer and the locked decision write. */
export function requireDecisionAnswerWith(
  reads: ApprovalReads,
  member: Actor,
  policy: InitiativePolicy | null,
  decision: OwnedProposal,
  project: Project,
  reply?: ApprovalReply,
  contribution = requireDecisionContributor(member, policy, project),
  answer?: ApprovalAnswer,
) {
  return Effect.gen(function* () {
    const admin = isAdministrator(member);
    yield* contribution;
    if (decision.status !== "proposed" || project.archivedAt)
      return yield* Effect.fail(
        problem(
          409,
          "Only proposed decisions on active projects can be changed.",
          decision.version,
        ),
      );
    // A person's own login may answer through any channel, their local agent's MCP session
    // included; the answer records its channel. Fleet agents stay under the rank rules below.
    if (decision.assigneeId && (member.agentRank || member.id !== decision.assigneeId))
      return yield* Effect.fail(problem(403, "The assigned person must answer this decision."));
    if (decision.humanResponseRequired && member.agentRank)
      return yield* Effect.fail(problem(403, "A person must resolve this decision."));
    if (member.agentRank && (decision.choices || (policy && decision.madeByType === "human")))
      return yield* Effect.fail(problem(403, "A person must resolve this decision."));
    const approval = approvalTarget(decision.choices);
    if (
      !admin &&
      !(answer?.readable ?? (yield* canReadDecisionApproval(reads, policy, decision.choices)))
    )
      return yield* Effect.fail(problem(404, "Document not found."));
    return yield* requireCurrentApproval(reads, project, approval, {
      approving: reply?.approving ?? false,
      ruleVersion: reply?.ruleVersion,
      decisionVersion: decision.version,
      reviewer: { member, decision },
      answer,
    });
  });
}

export function canAnswerDecisionWith(
  reads: ApprovalReads,
  member: Actor,
  policy: InitiativePolicy | null,
  decision: OwnedProposal,
  project: Project,
  contribution = requireDecisionContributor(member, policy, project),
  answer?: ApprovalAnswer,
) {
  if (member.agentRank && decision.recordedById !== member.id) return Effect.succeed(false);
  return requireDecisionAnswerWith(
    reads,
    member,
    policy,
    decision,
    project,
    undefined,
    contribution,
    answer,
  ).pipe(
    Effect.as(true),
    Effect.catchIf(
      (failure) => "status" in failure && failure.status < 500,
      () => Effect.succeed(false),
    ),
  );
}
