import { Effect, Schema, Struct } from "effect";
import { DecisionCommentInput } from "./decision-comments";
import { OnBehalf } from "./decision-provenance";
import {
  changeDecision,
  CountQuery as DecisionCountQuery,
  countDecisions,
  createDecision,
  DecisionEdit,
  DecisionRef,
  getDecision,
  listDecisions,
  listRevisions,
  NewDecision,
  Query as DecisionQuery,
  withoutPrivateResponse,
  StatusChange,
} from "./decisions";
import { Version } from "./initiative-contract";
import { tool } from "./mcp-tool";
import { problem } from "./problems";
import { readSelectedProject } from "./projects";
import { createDecisionComment, listDecisionComments } from "./stores/decision-comments/store";
import { PageQuery, Paragraph, Ref } from "./validation";

const { projectId: _projectId, ...decisionFields } = NewDecision.fields;
const decision = { decisionId: DecisionRef };
const project = { project: Ref };
const decisionReceipt = {
  receipt: (decision: Effect.Success<ReturnType<typeof changeDecision>>) => {
    const { approvalProgress, answerProvenance, assignee } = decision;
    return {
      ...Struct.pick(decision, [
        "id",
        "identifier",
        "title",
        "status",
        "version",
        "revisionNumber",
        "projectId",
        "assigneeId",
        "primaryIssueId",
        "requiredApprovers",
        "canAnswer",
        "canChangeAnswer",
        "selectedOptionId",
        "answeredAt",
        "acceptedAt",
        "acceptedByUserId",
        "rejectedAt",
        "rejectedByUserId",
        "withdrawnAt",
        "withdrawnByUserId",
        "supersedesId",
        "supersededById",
        "chatExpiresAt",
      ]),
      assignee: assignee && Struct.pick(assignee, ["userId", "displayName"]),
      approvalProgress:
        approvalProgress &&
        Struct.pick(approvalProgress, ["mode", "approvers", "approvedBy", "ruleVersion"]),
      answerProvenance:
        answerProvenance &&
        Struct.pick(answerProvenance, ["channel", "agentModel", "evidenceKind"]),
    };
  },
};

export const decisionTools = {
  subspace_list_decisions: tool(
    "List project decisions with optional filters.",
    true,
    Schema.Struct({ filters: Schema.optional(DecisionQuery) }),
    (member, { filters }) =>
      listDecisions(member, filters ?? {}).pipe(
        Effect.map((page) => ({
          ...page,
          items: page.items.map(withoutPrivateResponse),
        })),
      ),
  ),
  subspace_count_decisions: tool(
    "Count project decisions by status with optional filters.",
    true,
    Schema.Struct({ filters: Schema.optional(DecisionCountQuery) }),
    (member, { filters }) => countDecisions(member, filters ?? {}),
  ),
  subspace_get_decision: tool(
    "Get the current project decision and answer history by UUID or decision identifier.",
    true,
    Schema.Struct(decision),
    (member, { decisionId }) =>
      getDecision(member, decisionId).pipe(Effect.map(withoutPrivateResponse)),
  ),
  subspace_list_decision_comments: tool(
    "List root comments on a decision, oldest first.",
    true,
    Schema.Struct({ ...decision, ...PageQuery }),
    (member, { decisionId, ...query }) => listDecisionComments(member, decisionId, query),
  ),
  subspace_create_decision_comment: tool(
    "Comment on a decision or reply to a root comment using parentCommentId, when a person needs to read or act on it. Set needsAttention when asking a person to act. Agent posts without attention, a human mention or a reply to a person are grouped as updates. Not for acknowledgements or unchanged state.",
    false,
    Schema.Struct({ ...decision, ...DecisionCommentInput.fields }),
    (member, { decisionId, ...input }) => createDecisionComment(member, decisionId, input),
    {
      receipt: (comment) =>
        Struct.pick(comment, [
          "id",
          "decisionId",
          "parentCommentId",
          "version",
          "kind",
          "needsAttention",
        ]),
    },
  ),
  subspace_get_recorded_decision_response: tool(
    "Read the private response to a decision you recorded as a fleet officer: the person's alternative answer, comment and full answer provenance, whose evidence can quote them. Other MCP decision reads leave out the alternative answer, comment and evidence.",
    true,
    Schema.Struct(decision),
    (member, { decisionId }) =>
      Effect.gen(function* () {
        const record = yield* getDecision(member, decisionId);
        if (
          record.recordedByUserId !== member.id ||
          (member.agentRank !== "captain" && member.agentRank !== "rearAdmiral")
        )
          return yield* Effect.fail(problem(404, "Decision response not found."));
        return {
          identifier: record.identifier,
          status: record.status,
          selectedOptionId: record.selectedOptionId,
          customAnswer: record.customAnswer ?? null,
          answerNotes: record.answerNotes,
          answerProvenance: record.answerProvenance ?? null,
        };
      }),
  ),
  subspace_log_decision: tool(
    "Record a project decision. For agent proposals, link the work issue and supply primaryIssueId when linking several. Its human owner is assigned automatically. For a multiple-choice proposal, supply choices with stable option IDs and a recommendation. To ask in chat, set chatAnswerWindowMinutes and publish the returned decision reference. A person's local agent asking them to decide sets assigneeId to their user ID and shows the proposal with subspace_show.",
    false,
    Schema.Struct({ ...project, ...decisionFields }),
    (member, { project, ...input }) =>
      Effect.gen(function* () {
        const found = yield* readSelectedProject(member, project);
        return yield* createDecision(member, { ...input, projectId: found.project.id });
      }),
    decisionReceipt,
  ),
  subspace_update_decision: tool(
    "Edit a proposed decision.",
    false,
    Schema.Struct({ ...decision, changes: DecisionEdit }),
    (member, { decisionId, changes }) => changeDecision(member, decisionId, changes),
    decisionReceipt,
  ),
  subspace_set_decision_status: tool(
    'Accept or reject a proposed decision at its current version. As a person\'s local agent (kind "human"), answer only when the person asked you to. Send onBehalf with your model and version in agentModel, which is required, and quote their words in evidenceExcerpt when you can. The decision records that the answer came through an agent, with your model and any evidence. A fleet agent answers as itself, without onBehalf. A partial approval under an all-reviewers rule returns status proposed with approvalProgress.',
    false,
    StatusChange.mapFields(
      ({ withdrawalReason: _withdrawal, customAnswer: _custom, ...answer }) => ({
        ...decision,
        ...answer,
        status: Schema.Literals(["accepted", "rejected"]),
        onBehalf: Schema.optional(OnBehalf),
      }),
    ),
    (member, { decisionId, onBehalf, ...input }) =>
      changeDecision(member, decisionId, input, { channel: "mcpAgent", onBehalf }),
    decisionReceipt,
  ),
  subspace_withdraw_decision: tool(
    "Withdraw a pending proposal you recorded as an officer, or as an administrator. Supply its current version and a reason.",
    false,
    Schema.Struct({ ...decision, version: Version, reason: Paragraph(2000) }),
    (member, { decisionId, version, reason }) =>
      changeDecision(member, decisionId, {
        status: "withdrawn",
        version,
        withdrawalReason: reason,
      }),
    decisionReceipt,
  ),
  subspace_list_decision_revisions: tool(
    "List immutable decision revisions.",
    true,
    Schema.Struct({ ...decision, ...PageQuery }),
    (member, { decisionId, ...query }) => listRevisions(member, decisionId, query),
  ),
} as const;
