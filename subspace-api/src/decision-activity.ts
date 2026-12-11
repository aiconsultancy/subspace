import { Schema } from "effect";
import { Ref, Uuid } from "./validation";

const decisionActivity = {
  "decision.answer-changed": {
    event: "decision.answerChanged",
    noticeType: "decisionAnswerChanged",
  },
  "decision.comment-added": { event: "comment.created", noticeType: "decisionCommentAdded" },
  "decision.comment-edited": { event: "comment.edited", noticeType: null },
  "decision.comment-deleted": { event: "comment.deleted", noticeType: null },
} as const;

export function decisionActivityFor(action: string) {
  return Object.hasOwn(decisionActivity, action)
    ? decisionActivity[action as keyof typeof decisionActivity]
    : undefined;
}

export const DecisionChangeEvent = Schema.Struct({
  decisionId: Uuid,
  projectId: Uuid,
  identifier: Ref,
  action: Schema.Literals(Object.values(decisionActivity).map(({ event }) => event)),
  actorType: Schema.Literals(["human", "agent"]),
});
