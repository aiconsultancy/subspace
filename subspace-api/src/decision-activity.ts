import { Schema } from "effect";
import { Ref, Uuid } from "./validation";

export const decisionActivityActions = {
  "decision.answer-changed": "decision.answerChanged",
  "decision.comment-added": "comment.created",
  "decision.comment-edited": "comment.edited",
  "decision.comment-deleted": "comment.deleted",
} as const;

export const DecisionChangeEvent = Schema.Struct({
  decisionId: Uuid,
  projectId: Uuid,
  identifier: Ref,
  action: Schema.Literals(Object.values(decisionActivityActions)),
  actorType: Schema.Literals(["human", "agent"]),
});
