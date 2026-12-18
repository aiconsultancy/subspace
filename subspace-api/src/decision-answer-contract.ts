import { Schema } from "effect";
import { ChoiceResolutionFields } from "./decision-choices";
import { notesLimit } from "./decision-constants";
import { Version } from "./initiative-contract";
import { Line, NullableString, Paragraph, Timestamp, Uuid } from "./validation";

export const DecisionMember = Schema.Struct({
  userId: Uuid,
  displayName: Line(120),
  available: Schema.Boolean,
  kind: Schema.Literals(["human", "agent"]),
});

export const ApprovalRuleVersion = Schema.optionalKey(Uuid).annotateKey({
  description:
    "For a design or document approval under a reviewer rule, the approvalProgress.ruleVersion the answer was given under. A changed rule receives 409, as a stale version does.",
});
export const AnswerNotes = Schema.optionalKey(Paragraph(notesLimit)).annotateKey({
  description: "Plain text of up to 2,000 UTF-16 code units before trimming.",
});

const HistoryAnswer = Schema.Struct({
  status: Schema.Literals(["accepted", "rejected", "proposed"]),
  selectedOptionId: NullableString,
  optionLabel: NullableString,
  customAnswer: Schema.optional(NullableString),
  answerNotes: NullableString,
});
export const AnswerHistory = Schema.Array(
  Schema.Struct({
    id: Uuid,
    from: HistoryAnswer,
    to: HistoryAnswer,
    reason: Schema.String,
    changedBy: DecisionMember,
    changedAt: Timestamp,
  }),
);

export const AnswerChange = Schema.Struct({
  ...ChoiceResolutionFields,
  approvalRuleVersion: ApprovalRuleVersion,
  answerNotes: AnswerNotes,
  status: Schema.Literals(["accepted", "rejected", "proposed"]),
  reason: Schema.Trim.pipe(Schema.decodeTo(Paragraph(1000).check(Schema.isMinLength(1)))),
  version: Version,
});
