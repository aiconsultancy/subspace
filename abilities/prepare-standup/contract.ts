import { Schema } from "effect";
import { Ability } from "suco";
import {
  Gap,
  SUBSPACE_ERRORS,
  SUBSPACE_SECRETS,
  SubspaceDecision,
  SubspaceReference,
} from "../_subspace/schemas.ts";
import { CheckProjectHealth, Finding, Instant } from "../check-project-health/contract.ts";
import { Action, Channel, PrepareFleetBriefing } from "../prepare-fleet-briefing/contract.ts";

export class InvalidStandup extends Schema.TaggedError<InvalidStandup>()("InvalidStandup", {
  reason: Schema.String,
}) {}

export class PrepareStandup extends Ability("prepare-standup", {
  description:
    "Draft a Subspace standup for exactly one project or fleet. Supply ISO timestamps with offsets, since inclusive and until exclusive (default now). Shows recent issue activity, project or work-linked fleet decisions, and current blockers. Check gaps and channel freshness. Never contacts IRC.",
  effect: "reads",
  input: {
    project: Schema.optionalKey(SubspaceReference),
    fleet: Schema.optionalKey(SubspaceReference),
    since: Instant,
    until: Schema.optionalKey(Instant),
  },
  output: {
    draft: Schema.Literal(true),
    scope: Schema.Struct({ kind: Schema.Literals(["project", "fleet"]), reference: Schema.String }),
    observedAt: Instant,
    since: Instant,
    until: Instant,
    changes: Schema.Array(
      Schema.Struct({
        identifier: Schema.String,
        title: Schema.String,
        kind: Schema.String,
        occurredAt: Instant,
        activity: Schema.String,
        evidence: Schema.String,
      }),
    ),
    blockers: Schema.Array(
      Schema.Struct({ identifier: Schema.String, title: Schema.String, source: Schema.String }),
    ),
    decisions: Schema.Array(
      Schema.Struct({ ...SubspaceDecision.fields, updatedAt: Instant, source: Schema.String }),
    ),
    pendingDecisions: Schema.Array(Action),
    channels: Schema.Array(Channel),
    findings: Schema.Array(Finding),
    sources: Schema.Array(Schema.String),
    gaps: Schema.Array(Gap),
  },
  errors: [...SUBSPACE_ERRORS, InvalidStandup],
  secrets: SUBSPACE_SECRETS,
  uses: [PrepareFleetBriefing, CheckProjectHealth],
}) {}
