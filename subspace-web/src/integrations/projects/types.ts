/** Project types, picked from the generated API schema. */
import type { components, operations } from "@/lib/api/generated/schema.d.ts";

export type Project = components["schemas"]["Project"];

export type ProjectStatus = Project["status"];

/** The counts of `GET /issues/groups`. */
export interface IssueCounts {
  readonly groups: readonly Pick<
    components["schemas"]["IssueGroups"]["groups"][number],
    "stateType" | "count"
  >[];
}

/** Issues done out of everything that is not cancelled or a duplicate. */
export interface ProjectProgress {
  readonly done: number;
  readonly total: number;
}

/** A file attached to a project rather than one of its issues. */
export type ProjectAttachment = components["schemas"]["ProjectAttachment"];

export type ProjectAssignment = Omit<
  operations["projects.assignProject"]["requestBody"]["content"]["application/json"],
  "relayedCrew"
>;

export type ProjectUpdate =
  operations["projects.updateProject"]["requestBody"]["content"]["application/json"];

export type WorkflowUpdate =
  operations["workflow.replaceWorkflow"]["requestBody"]["content"]["application/json"];

export type DeleteState =
  operations["workflow.deleteState"]["parameters"]["query"];

export type ReviewRequirements =
  operations["reviews.requirements"]["responses"][200]["content"]["application/json"]["kinds"];

export type CodeReview =
  operations["reviews.codeReviews"]["responses"][200]["content"]["application/json"]["reviews"][number];

export type ApprovalCandidate =
  operations["projects.approvalCandidates"]["responses"][200]["content"]["application/json"]["items"][number];

export type DocumentType =
  operations["coreDocuments.types"]["responses"][200]["content"]["application/json"]["items"][number];

export type EditDocumentType =
  operations["coreDocuments.editType"]["requestBody"]["content"]["application/json"];

export type CreateDocumentType =
  operations["coreDocuments.createType"]["requestBody"]["content"]["application/json"];

export type CycleUpdate = Omit<
  operations["cycles.settings"]["requestBody"]["content"]["application/json"],
  "relayedCrew"
>;
