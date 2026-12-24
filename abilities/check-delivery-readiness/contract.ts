import { Schema } from "effect";
import { Ability } from "suco";
import { SUBSPACE_SECRETS } from "../_subspace/schemas.ts";
import { IssueKey } from "../_subspace/github.ts";
import { CheckReviewClearance } from "../check-review-clearance/contract.ts";

import { Sha } from "../check-review-clearance/review.ts";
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
  },
  errors: [],
  secrets: SUBSPACE_SECRETS,
  uses: [CheckReviewClearance],
}) {}
