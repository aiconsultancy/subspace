import { Schema } from "effect";
import { Line, Paragraph } from "../../validation";

const title = Line(200);
const summary = Line(300);

export const chatActionVariants = [
  Schema.Struct({ action: Schema.Literal("status"), input: Schema.Null }),
  Schema.Struct({
    action: Schema.Literal("issue-request"),
    input: Schema.Struct({
      title,
      summary,
      description: Schema.optionalKey(Paragraph(8_000)),
    }),
  }),
  Schema.Struct({
    action: Schema.Literal("draft-document"),
    input: Schema.Struct({
      title,
      summary,
      content: Paragraph(16_000).check(Schema.makeFilter((value) => value.trim().length > 0)),
      requestApproval: Schema.Boolean,
    }),
  }),
] as const;
export const ChatAction = Schema.Union(chatActionVariants);
export type ChatAction = typeof ChatAction.Type;
export const decodeChatAction = Schema.decodeUnknownSync(ChatAction, { onExcessProperty: "error" });

export const ChatReceipt = Schema.Struct({
  outcome: Schema.Literals(["status", "issue-created", "draft-recorded", "draft-submitted"]),
  reference: Schema.optionalKey(Schema.String),
});
export type ChatReceipt = typeof ChatReceipt.Type;

export const ChatResult = Schema.Struct({
  ...ChatReceipt.fields,
  status: Schema.optionalKey(
    Schema.Struct({
      project: Schema.String,
      issues: Schema.Array(Schema.Struct({ state: Schema.String, count: Schema.Int })),
      update: Schema.NullOr(Schema.String),
    }),
  ),
});
export type ChatResult = typeof ChatResult.Type;
