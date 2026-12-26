import { Schema } from "effect";
import { Ability } from "suco";
import { SUBSPACE_SECRETS, IssueKey, Sha } from "../_subspace/schemas.ts";

import { CheckReviewClearance } from "../check-review-clearance/contract.ts";

export const Finding = Schema.Struct({
  message: Schema.String,
  repair: Schema.NullOr(Schema.Literals(["todos", "evidence"])),
});
export type Blocker = string | typeof Finding.Type;
export class CheckDeliveryReadiness extends Ability("check-delivery-readiness", {
  description:
    "Read delivery readiness for an open GitHub PR and a Subspace issue. Supply verified review receipts, the head that passed local checks and any extra required check names. Resolve all blockers and repeat after any change. Never approves, closes, comments or merges.",
  effect: "reads",
  input: {
    issue: IssueKey,
    review: CheckReviewClearance.contract.input,
    localChecksPassedAt: Schema.optionalKey(Sha),
    maintainerReadAt: Schema.optionalKey(Sha),
    requiredChecks: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  },
  output: {
    ready: Schema.Boolean,
    issue: Schema.String,
    review: CheckReviewClearance.contract.output,
    evidenceId: Schema.NullOr(Schema.String),
    blockers: Schema.Array(Schema.String),
    findings: Schema.Array(Finding),
    evidenceVersion: Schema.NullOr(Schema.Int),
    mediaRevision: Schema.NullOr(Schema.Int),
  },
  errors: [],
  secrets: SUBSPACE_SECRETS,
  uses: [CheckReviewClearance],
}) {}
