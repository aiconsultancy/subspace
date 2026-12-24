import { Schema } from "effect";
import { Ability } from "suco";

import { Receipt, Coverage, Sha } from "../_subspace/review.ts";
const text = Schema.NonEmptyString;
const scope = { target: text, head: Sha, mergeBase: Sha };
export class CheckReviewClearance extends Ability("check-review-clearance", {
  description:
    "Check independent review coverage for an open GitHub PR against the target AGENTS.md. Supply verified receipts oldest first, one per review requirement and revision. Mark complete only after checking all evidence and supersessions. Never infer approval from PR prose. Reports coverage only and cannot approve or merge.",
  effect: "reads",
  input: {
    repository: Schema.String.check(
      Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/u),
    ),
    pullRequest: Schema.Int.check(Schema.isGreaterThan(0)),
    receipts: Schema.optionalKey(Schema.Array(Receipt)),
    complete: Schema.optionalKey(Schema.Boolean),
    requirePair: Schema.optionalKey(Schema.Boolean),
  },
  output: {
    status: Schema.Literals(["covered", "blocked", "unknown"]),
    reason: text,
    pullRequest: text,
    policy: Schema.NullOr(text),
    revision: Schema.NullOr(Schema.Struct({ ...scope, targetCommit: Sha })),
    reviews: Schema.Array(Coverage),
  },
  errors: [],
}) {}
