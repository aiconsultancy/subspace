import { Schema } from "effect";
import { Ability } from "suco";
import { SUBSPACE_SECRETS, IssueKey, Sha } from "../_subspace/schemas.ts";

import { CheckReviewClearance } from "../check-review-clearance/contract.ts";

export const Finding = Schema.Struct({
  code: Schema.optionalKey(Schema.Literal("issueCompleted")),
  message: Schema.String,
  repair: Schema.NullOr(Schema.Literals(["todos", "evidence"])),
});
export type Blocker = typeof Finding.Type;
export const block = (message: string): Blocker => ({ message, repair: null });
export const EvidencePin = Schema.Struct({
  id: Schema.String,
  version: Schema.Int,
  mediaRevision: Schema.Int,
});
type Pin = typeof EvidencePin.Type;
export const evidencePin = ({ id, version, mediaRevision }: Pin): Pin => ({
  id,
  version,
  mediaRevision,
});
export const sameEvidence = (a: Pin | null, b: Pin | null) =>
  a?.id === b?.id && a?.version === b?.version && a?.mediaRevision === b?.mediaRevision;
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
    pullDigest: Schema.NullOr(Schema.String),
    // Retain the original fields for callers that only show a readiness summary.
    evidenceId: Schema.NullOr(Schema.String),
    blockers: Schema.Array(Schema.String),
    findings: Schema.Array(Finding),
    evidence: Schema.NullOr(EvidencePin),
    fixtureHashes: Schema.Array(Schema.String),
  },
  errors: [],
  secrets: SUBSPACE_SECRETS,
  uses: [CheckReviewClearance],
}) {}
