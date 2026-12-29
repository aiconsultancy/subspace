import { Schema } from "effect";
import { Ability } from "suco";
import {
  SubspaceIssue,
  SubspaceProject,
  SubspaceReference,
  SUBSPACE_ERRORS,
  SUBSPACE_SECRETS,
} from "../_subspace/schemas.ts";

import { Instant, Timestamp, ReportGap } from "../_subspace/reporting.ts";

const nullable = Schema.NullOr(Schema.String);
const { key, name, status, targetDate, leadName, health } = SubspaceProject.fields;
export const Project = Schema.Struct({
  id: Schema.String,
  key,
  name,
  status,
  targetDate,
  leadName,
  health,
  archived: Schema.Boolean,
});
const { identifier, title, state, assignee, version, blocked } = SubspaceIssue.fields;
export const Work = Schema.Struct({
  identifier,
  title,
  state,
  assignee,
  version,
  blocked,
  lastActivityAt: Timestamp,
  milestoneId: nullable,
  cycleId: nullable,
  estimate: Schema.NullOr(Schema.Number),
});
export const Cycle = Schema.Struct({
  id: Schema.String,
  number: Schema.Int,
  state: Schema.String,
  startDate: Schema.String,
  endDate: Schema.String,
});
export const Milestone = Schema.Struct({
  id: Schema.String,
  name,
  status: Schema.String,
  targetDate,
});
export const Finding = Schema.Struct({
  kind: Schema.Literals(["blocked", "stalled", "missingEvidence", "overdueMilestone"]),
  severity: Schema.Literals(["warning", "high"]),
  keys: Schema.Array(Schema.String),
  lastActivityAt: Schema.NullOr(Timestamp),
  reason: Schema.String,
  followUp: Schema.String,
  source: Schema.String,
});

export class CheckProjectHealth extends Ability("check-project-health", {
  description:
    "Check current Subspace work, blockers, stalled started issues, overdue milestones and completions without evidence. asOf is an ISO threshold clock with UTC offset, not a historical snapshot. Dates use UTC. Check coverage and gaps before relying on findings.",
  effect: "reads",
  input: {
    project: SubspaceReference,
    asOf: Schema.optionalKey(Instant),
    staleDays: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 365 }))),
  },
  output: {
    project: Project,
    observedAt: Instant,
    asOf: Instant,
    staleDays: Schema.Int,
    active: Schema.Boolean,
    coverage: Schema.Literals(["complete", "partial", "inactive"]),
    issues: Schema.Array(Work),
    cycles: Schema.Array(Cycle),
    milestones: Schema.Array(Milestone),
    findings: Schema.Array(Finding),
    sources: Schema.Array(Schema.String),
    gaps: Schema.Array(ReportGap),
  },
  errors: SUBSPACE_ERRORS,
  secrets: SUBSPACE_SECRETS,
}) {}
