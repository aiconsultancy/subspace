import { Effect, Schema } from "effect";
import { approveDesign, approveDocument, requestDesignChanges } from "./mcp-apps/contract";
import { problem } from "./problems";
import { answerChannels, answerEvidenceKinds } from "./schema";
import { Line, Paragraph, Uuid } from "./validation";

const OptionId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,39}$/u));
const DecisionOption = Schema.Struct({
  id: OptionId,
  label: Line(160),
  description: Schema.optional(Line(400)),
  notes: Schema.optionalKey(Schema.Literals(["optional", "required"])),
});

export { approveDesign, approveDocument, requestDesignChanges };
export const DesignApproval = Schema.Struct({
  issueId: Uuid,
  documentId: Uuid,
  documentRevision: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 })),
  documentReference: Schema.optional(Line(50)),
  revisionNotes: Schema.optional(Paragraph(2000)),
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
  selectedOptionId: Schema.optional(OptionId),
  chatAnswerSource: Schema.optional(ChatAnswerSource),
  revisionNotes: Schema.optional(Paragraph(2000)),
};

export type AnswerChannel = (typeof answerChannels)[number];
export type AnswerEvidenceKind = (typeof answerEvidenceKinds)[number];

/** How an answer reached the decision, as it is saved and returned. */
export const AnswerProvenance = Schema.Struct({
  channel: Schema.Literals(answerChannels),
  agentModel: Schema.NullOr(Schema.String),
  evidenceKind: Schema.NullOr(Schema.Literals(answerEvidenceKinds)),
  evidenceReference: Schema.NullOr(Schema.String),
  evidenceExcerpt: Schema.NullOr(Schema.String),
}).annotate({
  identifier: "DecisionAnswerProvenance",
  description:
    "How an answer reached the decision: its channel and, for a person's agent, the agent's model and evidence. A decision returns null until it is answered.",
});
export type AnswerProvenance = typeof AnswerProvenance.Type;

/** What a person's agent states about itself when it answers for them over MCP. */
export const OnBehalf = Schema.Struct({
  agentModel: Line(100).annotate({
    description: "Your model and version, such as Claude Opus 5.5.",
  }),
  evidenceKind: Schema.optional(Schema.Literals(answerEvidenceKinds)),
  evidenceReference: Schema.optional(Paragraph(2000)).annotate({
    description: "Where the person asked you, such as a session or thread.",
  }),
  evidenceExcerpt: Schema.optional(Paragraph(4000)).annotate({
    description: "The person's words, quoted.",
  }),
});

/**
 * The provenance a trusted server-side caller states for an answer it relays: the channel it
 * serves and, for a person's agent, the agent's model and evidence. Never decoded from a client's
 * request body.
 */
export type AnswerProvenanceInput = {
  readonly channel: AnswerChannel;
  readonly agentModel?: string | null | undefined;
  readonly evidenceKind?: AnswerEvidenceKind | null | undefined;
  readonly evidenceReference?: string | null | undefined;
  readonly evidenceExcerpt?: string | null | undefined;
};

type Answerer = {
  readonly agentRank: string | null;
  readonly agentModel: string | null;
  readonly source?: "rest" | "mcp" | undefined;
};

/**
 * The provenance an answer saves. A trusted caller's channel wins. Otherwise an MCP request is a
 * person's agent, an IRC chat answer source is IRC, and anything else is Decisions. A fleet agent
 * answers as itself, with its registered model.
 */
export function resolveAnswerProvenance(
  answerer: Answerer,
  chatAnswerSource: typeof ChatAnswerSource.Type | null | undefined,
  trusted?: AnswerProvenanceInput,
) {
  const text = (value: string | null | undefined) => value?.trim() || null;
  const agentModel = text(trusted?.agentModel);
  const evidenceKind = trusted?.evidenceKind ?? null;
  const evidenceReference = text(trusted?.evidenceReference);
  const evidenceExcerpt = text(trusted?.evidenceExcerpt);
  if (answerer.agentRank && (agentModel || evidenceKind || evidenceReference || evidenceExcerpt))
    return Effect.fail(
      problem(400, "A fleet agent answers as itself. Leave out on-behalf provenance."),
    );
  const channel: AnswerChannel =
    trusted?.channel ??
    (answerer.source === "mcp"
      ? "mcpAgent"
      : chatAnswerSource?.kind === "ircMessage"
        ? "irc"
        : "decisions");
  return Effect.succeed({
    channel,
    agentModel: agentModel ?? (answerer.agentRank ? answerer.agentModel : null),
    evidenceKind,
    evidenceReference,
    evidenceExcerpt,
  } satisfies AnswerProvenance);
}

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
      if (selectedOptionId || chatAnswerSource || revisionNotes !== undefined)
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
