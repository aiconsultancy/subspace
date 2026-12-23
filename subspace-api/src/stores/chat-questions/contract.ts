import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { type Effect, Schema } from "effect";
import type { RoleSource } from "../../identity";
import type { projectChatQuestions } from "../../schema";
import { Line, Paragraph, Uuid } from "../../validation";
import type { AuditActor } from "../audit/contract";
import type { ProjectRosterEdits } from "../project-members/contract";

export const QuestionText = Paragraph(2000).check(
  Schema.makeFilter((value) => value.trim().length > 0),
);
const strict = { parseOptions: { onExcessProperty: "error" } } as const;
const question = { questionId: Uuid };
export const QuestionCommand = Schema.Union([
  Schema.Struct({
    action: Schema.Literals(["prepare-question", "claim-question", "question-delivery"]),
    input: Schema.Struct(question).annotate(strict),
  }).annotate(strict),
  Schema.Struct({
    action: Schema.Literal("record-question"),
    input: Schema.Struct({ ...question, messageId: Line(500) }).annotate(strict),
  }).annotate(strict),
]).annotate(strict);
const AnswerAction = Schema.Literals(["reply", "advice"]);
export const AnswerCommand = Schema.Struct({
  action: AnswerAction,
  input: Schema.Struct({
    ...question,
    messageId: Schema.NullOr(Line(500)),
    text: QuestionText,
  }).annotate(strict),
}).annotate(strict);
export const QuestionResult = Schema.Struct({
  outcome: Schema.String,
  issuedId: Uuid,
  text: Schema.optionalKey(QuestionText),
  answerAction: Schema.optionalKey(AnswerAction),
});

export type QuestionTarget = {
  organisationId: string;
  projectId: string;
  routeId: string;
  generation: string;
  officerId: string;
  userId: string;
  actorId: string;
  bindingId: string;
  conversationKind: string;
  adviceTopic?: string | undefined;
  requestId: string;
  source: RoleSource;
};

export type QuestionRow = typeof projectChatQuestions.$inferSelect;
type Result<A> = Effect.Effect<A, EffectDrizzleQueryError>;
export type QuestionStore = {
  roster: ProjectRosterEdits;
  actor: (org: string, id: string) => Result<AuditActor | undefined>;
  find: (org: string, id: string) => Result<QuestionRow | undefined>;
  messageTaken: (row: QuestionRow, messageId: string) => Result<boolean>;
  create: (input: typeof projectChatQuestions.$inferInsert) => Result<void>;
  change: (
    row: QuestionRow,
    values: Partial<
      Pick<QuestionRow, "claimId" | "deliveryChecked" | "messageId" | "admissionId" | "answer">
    >,
  ) => Result<void>;
};
