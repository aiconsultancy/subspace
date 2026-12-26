import { Schema } from "effect";
import { Ability } from "suco";
import {
  SubspaceAgent,
  SubspaceText,
  Card,
  SUBSPACE_SECRETS,
  WRITE_ERRORS,
} from "../_subspace/schemas.ts";
import { PrepareReview } from "../prepare-review/contract.ts";
import { CheckDeliveryReadiness } from "../check-delivery-readiness/contract.ts";
import {
  CollectDeliveryEvidence,
  EvidenceError,
  digest,
  Preview,
} from "../collect-delivery-evidence/contract.ts";

const id = Schema.String.check(Schema.isUUID());
export const Todo = Schema.Struct({
  id,
  text: Schema.String,
  done: Schema.Boolean,
  version: Schema.Int,
});
export const State = Schema.Struct({ id, name: Schema.String, type: Schema.String });
export const Proposal = Schema.Struct({
  actor: Schema.String,
  origin: Schema.String,
  issue: Schema.String,
  version: Schema.Int,
  pullRequest: Schema.String,
  head: Schema.String,
  criteria: Schema.Array(Schema.String),
  questions: Schema.Array(Schema.String),
  requirements: Schema.Array(Schema.String),
  todos: Schema.Array(Todo),
  closeAs: Schema.NullOr(State),
  evidence: Schema.NullOr(Preview),
  fixtureHashes: Schema.Array(Schema.String),
  warning: Schema.String,
});
export const Step = Schema.Struct({
  action: Schema.Union([
    Schema.Literals(["evidence", "close"]),
    Schema.TemplateLiteral(["todo/", id]),
  ]),
  status: Schema.Literals(["done", "refused", "observed", "uncertain"]),
});
export class CompleteIssue extends Ability("complete-issue", {
  description:
    "Preview completing an issue against an open PR. Inspect the exact preview and verify all acceptance criteria and fixtures before supplying approval. May publish evidence, finish only listed to-dos and close last. Does not merge. A partial or uncertain result requires inspection and a new preview.",
  effect: "writes",
  input: {
    delivery: CheckDeliveryReadiness.contract.input,
    todoIds: Schema.optionalKey(Schema.Array(id).check(Schema.isMaxLength(200))),
    evidence: Schema.optionalKey(
      Schema.Struct({
        title: Schema.NonEmptyString,
        checks: SubspaceText.check(Schema.isMaxLength(10000)),
        cards: Schema.Array(Card).check(Schema.isMaxLength(12)),
        agent: SubspaceAgent,
      }),
    ),
    approval: Schema.optionalKey(
      Schema.Struct({
        digest,
        acceptanceVerified: Schema.Literal(true),
        acceptNonAtomicClose: Schema.Literal(true),
        closeBeforeMerge: Schema.Literal(true),
        fixturesVerified: Schema.optionalKey(Schema.Literal(true)),
      }),
    ),
  },
  output: {
    status: Schema.Literals(["preview", "blocked", "stopped", "completed"]),
    preview: Proposal,
    digest,
    blockers: Schema.Array(Schema.String),
    steps: Schema.Array(Step),
    observedAt: Schema.String,
  },
  errors: [...WRITE_ERRORS, EvidenceError],
  secrets: SUBSPACE_SECRETS,
  uses: [PrepareReview, CheckDeliveryReadiness, CollectDeliveryEvidence],
}) {}
