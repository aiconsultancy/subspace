import { Schema } from "effect";
import { Ability } from "suco";
import {
  IssueKey,
  SUBSPACE_ERRORS,
  SUBSPACE_SECRETS,
  SubspaceAgent,
  SubspaceReference,
} from "../_subspace/schemas.ts";
import { PlanCycle, PlanInitiative, PlanInput } from "../plan-initiative/contract.ts";
import { PrepareFleetBriefing } from "../prepare-fleet-briefing/contract.ts";

const actions = Schema.Literals(["assign", "notify", "both"]);
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const status = Schema.Literals(["none", "proposed", "done", "refused", "uncertain", "observed"]);
export const Handover = Schema.Struct({
  issue: IssueKey,
  issueId: Schema.String,
  version: Schema.Int,
  handoverVersion: Schema.Int,
  initiative: Schema.String,
  fleet: Schema.String,
  captain: Schema.String,
  assigneeId: Schema.String,
  shipId: Schema.String,
  channel: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
  actor: Schema.String,
  agent: SubspaceAgent,
  actions,
});
export class CoordinateFleet extends Ability("coordinate-fleet", {
  description:
    "Preview one initiative issue for an enrolled captain without other open work. Assign by default, notify the current captain, or both. Inspect the recipient and exact message. Supply approval with the digest and matching actions only after explicit permission for each. IRC requires the paired Subspace helper. Check uncertain outcomes manually before further action.",
  effect: "writes",
  input: {
    initiative: PlanInput.fields.initiative,
    issue: IssueKey,
    fleet: SubspaceReference,
    agent: SubspaceAgent.check(Schema.isMaxLength(60)),
    actions: Schema.optionalKey(actions),
    approval: Schema.optionalKey(Schema.Struct({ digest, actions })),
  },
  output: {
    observedAt: Schema.String,
    preview: Schema.NullOr(Handover),
    digest: Schema.NullOr(digest),
    assignment: status,
    notification: status,
    reasons: Schema.Array(Schema.String),
    sources: Schema.Array(Schema.String),
  },
  secrets: SUBSPACE_SECRETS,
  errors: [...SUBSPACE_ERRORS, PlanCycle],
  uses: [PlanInitiative, PrepareFleetBriefing],
}) {}
export type Request = typeof CoordinateFleet.contract.input.Type;
export type Result = typeof CoordinateFleet.contract.output.Type;
export type Proposal = typeof Handover.Type;
