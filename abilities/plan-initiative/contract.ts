import { Schema } from "effect";
import { Ability } from "suco";
import { IssueKey, SUBSPACE_ERRORS, SUBSPACE_SECRETS } from "../_subspace/schemas.ts";
import { PrepareFeatureWork } from "../prepare-feature-work/contract.ts";
import { CheckProjectHealth } from "../check-project-health/contract.ts";

const texts = Schema.Array(Schema.String);
export const PlanInput = Schema.Struct({
  initiative: Schema.String.check(Schema.isUUID()),
  issues: Schema.Array(IssueKey).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
});
export const Initiative = Schema.Struct({
  id: Schema.String,
  version: Schema.Int,
  name: Schema.String,
  archived: Schema.Boolean,
  ancestorArchived: Schema.Boolean,
  status: Schema.String,
  targetDate: Schema.NullOr(Schema.String),
  fleetId: Schema.NullOr(Schema.String),
  effectiveFleetIds: Schema.optionalKey(texts),
});
export class PlanCycle extends Schema.TaggedError<PlanCycle>()("PlanCycle", { remaining: texts }) {}
export class PlanInitiative extends Ability("plan-initiative", {
  description:
    "Preview a dependency-ordered initiative plan from one to eight existing issue keys. Reuse scoped work, propose milestones and owners, flag open decisions and capacity uncertainty. No records are created. Review gaps and dependencies outside the selection.",
  effect: "reads",
  input: PlanInput.fields,
  output: {
    initiative: Initiative,
    candidates: Schema.Array(
      Schema.Struct({
        identifier: Schema.String,
        title: Schema.String,
        version: Schema.Int,
        dependsOn: texts,
        requirements: texts,
        acceptanceCriteria: texts,
        suggestedOwner: Schema.NullOr(Schema.String),
        openDecisions: texts,
        estimate: Schema.NullOr(Schema.Number),
        source: Schema.String,
      }),
    ),
    phases: Schema.Array(
      Schema.Struct({ phase: Schema.Int, issues: texts, milestone: Schema.String }),
    ),
    constraints: texts,
    sources: texts,
    gaps: texts,
    observedAt: Schema.String,
  },
  errors: [...SUBSPACE_ERRORS, PlanCycle],
  secrets: SUBSPACE_SECRETS,
  uses: [PrepareFeatureWork, CheckProjectHealth],
}) {}
