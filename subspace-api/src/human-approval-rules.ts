import { Schema } from "effect";
import { Uuid } from "./validation";

export const humanApprovalRuleModes = ["any", "all"] as const;
export const ApprovalRuleMode = Schema.Literals(humanApprovalRuleModes);
const Approvers = Schema.Array(Uuid).check(
  Schema.makeFilter(
    (ids) =>
      ids.length >= 1 &&
      ids.length <= 20 &&
      new Set(ids.map((id) => id.toLowerCase())).size === ids.length,
    { expected: "one to twenty distinct approvers" },
  ),
);

export const HumanApprovalRules = Schema.Record(
  Schema.String,
  Schema.Struct({
    mode: ApprovalRuleMode,
    approvers: Approvers,
    ruleVersion: Schema.optional(Uuid),
  }),
);
export type HumanApprovalRules = typeof HumanApprovalRules.Type;

export const ApprovalProgress = Schema.Struct({
  mode: ApprovalRuleMode,
  approvers: Approvers,
  ruleVersion: Uuid,
  approvedBy: Schema.Array(Uuid),
});
export type ApprovalProgress = typeof ApprovalProgress.Type;
