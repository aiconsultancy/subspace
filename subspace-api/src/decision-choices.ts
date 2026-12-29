import { Effect, Schema } from "effect";
import {
  approveDesign,
  approveDocument,
  notesLimit,
  requestDesignChanges,
} from "./decision-constants";
import { problem } from "./problems";
import { Line, Paragraph, Uuid } from "./validation";

const OptionId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,39}$/u));
const DecisionOption = Schema.Struct({
  id: OptionId,
  label: Line(160),
  description: Schema.optional(Line(400)),
  notes: Schema.optionalKey(Schema.Literals(["optional", "required"])),
});

export const DesignApproval = Schema.Struct({
  issueId: Uuid,
  documentId: Uuid,
  documentRevision: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 })),
  documentReference: Schema.optional(Line(50)),
  revisionNotes: Schema.optional(Paragraph(notesLimit)),
});

export const DecisionChoices = Schema.Struct({
  options: Schema.Array(DecisionOption).check(Schema.isMinLength(2), Schema.isMaxLength(10)),
  recommendedOptionId: OptionId,
  designApproval: Schema.optional(DesignApproval),
  documentApproval: Schema.optional(DesignApproval),
});

export function approvalTarget(choices: typeof DecisionChoices.Type | null | undefined) {
  if (choices?.designApproval)
    return {
      field: "designApproval" as const,
      target: choices.designApproval,
      approve: approveDesign,
    };
  if (choices?.documentApproval)
    return {
      field: "documentApproval" as const,
      target: choices.documentApproval,
      approve: approveDocument,
    };
  return undefined;
}

export const ChatAnswerSource = Schema.Struct({
  kind: Schema.Literals(["ircMessage", "slackMessage"]),
  reference: Line(500),
});

export const ChoiceResolutionFields = {
  customAnswer: Schema.optionalKey(Paragraph(notesLimit)),
  selectedOptionId: Schema.optional(OptionId),
  chatAnswerSource: Schema.optional(ChatAnswerSource),
  revisionNotes: Schema.optional(Paragraph(notesLimit)),
};

export function validateChoices(choices: typeof DecisionChoices.Type) {
  const ids = new Set(choices.options.map(({ id }) => id));
  if (ids.size !== choices.options.length || !ids.has(choices.recommendedOptionId))
    return Effect.fail(
      problem(400, "Give each option a unique ID and recommend one of those options."),
    );
  const approval = approvalTarget(choices);
  if (choices.designApproval && choices.documentApproval)
    return Effect.fail(problem(400, "A decision can approve one document revision."));
  if (approval && choices.options.some((option) => option.notes))
    return Effect.fail(problem(400, "Approval options use revisionNotes for requested changes."));
  if (approval && (ids.size !== 2 || !ids.has(approval.approve) || !ids.has(requestDesignChanges)))
    return Effect.fail(
      problem(400, "A document approval needs Approve and Request changes choices."),
    );
  return Effect.void;
}

type Resolution = {
  status: "accepted" | "rejected";
  version?: number | undefined;
  customAnswer?: string | undefined;
  selectedOptionId?: string | undefined;
  chatAnswerSource?: typeof ChatAnswerSource.Type | undefined;
  revisionNotes?: string | undefined;
  answerNotes?: string | undefined;
};

type Proposal = {
  choices: typeof DecisionChoices.Type | null;
  chatExpiresAt: Date | null;
  version: number;
};

/** Resolve the option in the same transaction as the decision status and revision. */
export function resolveChoice(proposal: Proposal, answer: Resolution, isAgent: boolean, now: Date) {
  return Effect.gen(function* () {
    const { choices, chatExpiresAt, version } = proposal;
    const { status, selectedOptionId, chatAnswerSource, revisionNotes, answerNotes } = answer;
    const option = choices?.options.find(({ id }) => id === selectedOptionId);
    if (answerNotes !== undefined && chatAnswerSource)
      return yield* Effect.fail(problem(400, "This answer doesn't take notes."));
    const notes = answerNotes?.trim() || null;
    if (!choices) {
      if (
        answer.customAnswer !== undefined ||
        selectedOptionId ||
        chatAnswerSource ||
        revisionNotes !== undefined
      )
        return yield* Effect.fail(problem(400, "This decision does not have selectable options."));
      return { answerNotes: notes };
    }
    if (isAgent) return yield* Effect.fail(problem(403, "A person must resolve this decision."));
    if (answer.version !== version)
      return yield* Effect.fail(
        problem(409, "Read the current decision before resolving it.", version),
      );
    if (
      chatAnswerSource &&
      (option?.notes === "required" || !chatExpiresAt || chatExpiresAt <= now)
    )
      return yield* Effect.fail(problem(409, "Answer this question in Decisions.", version));
    const approval = approvalTarget(choices);
    if (answer.customAnswer !== undefined) {
      const customAnswer = answer.customAnswer.trim();
      if (
        approval ||
        status !== "accepted" ||
        selectedOptionId !== undefined ||
        chatAnswerSource ||
        revisionNotes !== undefined ||
        !customAnswer ||
        answer.customAnswer.length > notesLimit
      )
        return yield* Effect.fail(
          problem(400, "Give one alternative answer on a choice-based decision."),
        );
      return { customAnswer, selectedOptionId: null, chatAnswerSource: null, answerNotes: notes };
    }
    if (approval) {
      if (status === "rejected" && selectedOptionId === requestDesignChanges) {
        const feedback = revisionNotes?.trim();
        if (!feedback) return yield* Effect.fail(problem(400, "Describe the requested changes."));
        return {
          selectedOptionId,
          chatAnswerSource: null,
          choices: {
            ...choices,
            [approval.field]: { ...approval.target, revisionNotes: feedback },
          },
          answerNotes: notes,
        };
      }
      if (status !== "accepted" || selectedOptionId !== approval.approve)
        return yield* Effect.fail(problem(400, "Approve the document or request changes."));
    }
    if (revisionNotes !== undefined)
      return yield* Effect.fail(
        problem(400, "Revision notes belong to an approval changes request."),
      );
    if (status === "rejected" && selectedOptionId)
      return yield* Effect.fail(problem(400, "Reject the proposal without selecting an option."));
    if (status === "accepted" && !selectedOptionId)
      return yield* Effect.fail(problem(400, "Choose an option to accept this proposal."));
    const choice = selectedOptionId ?? null;
    if (choice && !option)
      return yield* Effect.fail(problem(400, "The selected option is not on this proposal."));
    if (option?.notes === "required" && !notes)
      return yield* Effect.fail(problem(400, "Add notes for this option."));
    return {
      selectedOptionId: choice,
      chatAnswerSource: chatAnswerSource ?? null,
      answerNotes: notes,
    };
  });
}
