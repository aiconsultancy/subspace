import { Effect, Schema } from "effect";
import { problem } from "./problems";
import { Line } from "./validation";

const OptionId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,39}$/u));
const DecisionOption = Schema.Struct({
  id: OptionId,
  label: Line(160),
  description: Schema.optional(Line(400)),
});

export const DecisionChoices = Schema.Struct({
  options: Schema.Array(DecisionOption).check(Schema.isMinLength(2), Schema.isMaxLength(10)),
  recommendedOptionId: OptionId,
});

export const ChatAnswerSource = Schema.Struct({
  kind: Schema.Literals(["ircMessage", "slackMessage"]),
  reference: Line(500),
});

export const ChoiceResolutionFields = {
  selectedOptionId: Schema.optional(OptionId),
  chatAnswerSource: Schema.optional(ChatAnswerSource),
};

export function validateChoices(choices: typeof DecisionChoices.Type) {
  const ids = new Set(choices.options.map(({ id }) => id));
  if (ids.size !== choices.options.length || !ids.has(choices.recommendedOptionId))
    return Effect.fail(
      problem(400, "Give each option a unique ID and recommend one of those options."),
    );
  return Effect.void;
}

type Resolution = {
  status: "accepted" | "rejected";
  version?: number | undefined;
  selectedOptionId?: string | undefined;
  chatAnswerSource?: typeof ChatAnswerSource.Type | undefined;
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
    const { status, selectedOptionId, chatAnswerSource } = answer;
    if (!choices) {
      if (selectedOptionId || chatAnswerSource)
        return yield* Effect.fail(problem(400, "This decision does not have selectable options."));
      return {};
    }
    if (isAgent) return yield* Effect.fail(problem(403, "A person must resolve this decision."));
    if (answer.version !== version)
      return yield* Effect.fail(
        problem(409, "Read the current decision before resolving it.", version),
      );
    if (chatAnswerSource && (!chatExpiresAt || chatExpiresAt <= now))
      return yield* Effect.fail(problem(409, "Answer this question in Decisions.", version));
    if (status === "rejected" && selectedOptionId)
      return yield* Effect.fail(problem(400, "Reject the proposal without selecting an option."));
    if (status === "accepted" && !selectedOptionId)
      return yield* Effect.fail(problem(400, "Choose an option to accept this proposal."));
    const choice = selectedOptionId ?? null;
    if (choice && !choices.options.some(({ id }) => id === choice))
      return yield* Effect.fail(problem(400, "The selected option is not on this proposal."));
    return { selectedOptionId: choice, chatAnswerSource: chatAnswerSource ?? null };
  });
}
