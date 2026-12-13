import { Schema } from "effect";
import { IssueFields } from "./issue-contract";
import { IssueEvidence } from "./issue-evidence-model";
import { Milestone as ProjectMilestone } from "./projects";
import { PageQuery, Paragraph, Timestamp } from "./validation";

const { id, identifier, title, type, state } = IssueFields.fields;
const Tracker = Schema.Struct({ id, identifier, title });
const Milestone = Schema.Struct({
  id: ProjectMilestone.fields.id,
  name: ProjectMilestone.fields.name,
});

export const ProjectEvidenceQuery = Schema.Struct({
  groupBy: Schema.optional(Schema.Literals(["tracker", "milestone", "none"])),
  state: Schema.optional(Schema.Literals(["all", "completed", "open"])),
  addedBy: Schema.optional(Schema.Literals(["anyone", "people", "agents"])),
  q: Schema.optional(Paragraph(200)),
  ...PageQuery,
});

export const ProjectEvidence = Schema.Struct({
  summary: Schema.Struct({
    issuesWithEvidence: Schema.Int,
    entries: Schema.Int,
    completedWithoutEvidence: Schema.Int,
  }),
  groups: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      tracker: Schema.NullOr(Tracker),
      milestone: Schema.NullOr(Milestone),
      issuesWithEvidence: Schema.Int,
      issuesTotal: Schema.Int,
    }),
  ),
  items: Schema.Array(
    Schema.Struct({
      id,
      identifier,
      title,
      type,
      state,
      parent: Schema.NullOr(Tracker),
      milestone: Schema.NullOr(Milestone),
      groupKey: Schema.String,
      evidenceCount: Schema.Int,
      latestEvidenceAt: Timestamp,
      evidence: Schema.Array(IssueEvidence),
    }),
  ),
  nextCursor: Schema.NullOr(Schema.String),
}).annotate({ identifier: "ProjectEvidence" });
