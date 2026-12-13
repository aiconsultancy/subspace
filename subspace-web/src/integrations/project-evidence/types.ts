import type { InfiniteData } from "@tanstack/react-query";
import type { components, operations } from "@/lib/api/generated/schema.d.ts";

export type ProjectEvidence = components["schemas"]["ProjectEvidence"];

export type EvidenceDirectory = Pick<ProjectEvidence, "groups" | "summary">;

export interface EvidenceContinuation {
  readonly cursor: string;
  readonly directory: EvidenceDirectory;
}

export type ProjectEvidenceSnapshot = InfiniteData<
  ProjectEvidence,
  EvidenceContinuation | undefined
>;

export type ProjectEvidenceConflict =
  operations["projects.projectEvidence"]["responses"][409]["content"]["application/problem+json"];

export type ProjectEvidenceRow = ProjectEvidence["items"][number];

export type ProjectEvidenceGroup = ProjectEvidence["groups"][number];

export type ProjectEvidenceQuery = NonNullable<
  operations["projects.projectEvidence"]["parameters"]["query"]
>;

export type ProjectEvidenceFilters = Required<
  Omit<ProjectEvidenceQuery, "limit" | "cursor">
>;
