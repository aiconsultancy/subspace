import type { components, operations } from "@/lib/api/generated/schema.d.ts";

export type ProjectEvidence = components["schemas"]["ProjectEvidence"];

export type ProjectEvidenceRow = ProjectEvidence["items"][number];

export type ProjectEvidenceGroup = ProjectEvidence["groups"][number];

export type ProjectEvidenceQuery = NonNullable<
  operations["projects.projectEvidence"]["parameters"]["query"]
>;

export type ProjectEvidenceFilters = Required<
  Omit<ProjectEvidenceQuery, "limit" | "cursor">
>;
