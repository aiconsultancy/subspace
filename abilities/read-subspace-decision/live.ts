import { accountFor } from "../_subspace/client.ts";
import { Effect, Schema } from "effect";
import { SubspaceDecision, SubspaceDecisionOption } from "../_subspace/schemas.ts";
import { ReadSubspaceDecision } from "./contract.ts";

const optionalText = Schema.String.pipe(Schema.NullOr, Schema.optionalKey);

const Detail = Schema.Struct({
  ...SubspaceDecision.fields,
  decision: Schema.String,
  context: Schema.String,
  why: Schema.String,
  alternatives: Schema.String,
  implications: Schema.String,
  choices: Schema.Struct({
    options: Schema.Array(SubspaceDecisionOption),
  }).pipe(Schema.NullOr, Schema.optionalKey),
  selectedOptionId: optionalText,
  customAnswer: optionalText,
  answerNotes: Schema.NullOr(Schema.String),
});

export const ReadSubspaceDecisionLive = ReadSubspaceDecision.live(
  Effect.succeed(({ decision: reference }, { secrets }) =>
    accountFor(secrets.SUBSPACE_TOKEN)
      .get(`/decisions/${encodeURIComponent(reference)}`, Detail)
      .pipe(
        Effect.map(({ choices, selectedOptionId, customAnswer, answerNotes, ...decision }) => ({
          ...decision,
          options: choices?.options ?? [],
          answer: {
            option: selectedOptionId ?? null,
            other: customAnswer ?? null,
            notes: answerNotes,
          },
        })),
      ),
  ),
);
