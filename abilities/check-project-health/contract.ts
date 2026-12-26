import { Schema } from "effect";
import { Ability } from "suco";
import {
  Gap,
  SubspaceIssue,
  SubspaceProject,
  SubspaceReference,
  SUBSPACE_ERRORS,
  SUBSPACE_SECRETS,
} from "../_subspace/schemas.ts";

// An explicit offset makes the same standup window portable between operators.
export const Instant = Schema.String.check(
  Schema.isPattern(
    /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/u,
  ),
  Schema.makeFilter(
    (s) =>
      Number.isFinite(Date.parse(s)) &&
      new Date(s.slice(0, 10)).toISOString().slice(0, 10) === s.slice(0, 10),
    { expected: "an ISO timestamp with a valid date and explicit UTC offset" },
  ),
);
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
  lastActivityAt: Instant,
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
  lastActivityAt: Schema.NullOr(Instant),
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
    gaps: Schema.Array(Gap),
  },
  errors: SUBSPACE_ERRORS,
  secrets: SUBSPACE_SECRETS,
}) {}
