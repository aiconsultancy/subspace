import { projectKeys } from "@/integrations/projects/keys.ts";

/**
 * Query keys for documents. Project documents sit under the project's key,
 * so a project refresh covers them; issue documents under the reference.
 */
export const documentKeys = {
  /** Every issue document's reads. */
  issueDocuments: ["document"] as const,
  projectList: (projectKey: string) =>
    [...projectKeys.project(projectKey), "documents"] as const,
  catalogue: (projectKey: string) =>
    [...projectKeys.project(projectKey), "document-catalogue"] as const,
  projectDocument: (projectKey: string, documentId: string) =>
    [...projectKeys.project(projectKey), "document", documentId] as const,
  document: (reference: string) =>
    ["document", reference.toUpperCase()] as const,
  latest: (reference: string) =>
    ["document", reference.toUpperCase(), "latest"] as const,
  revisions: (reference: string) =>
    ["document", reference.toUpperCase(), "revisions"] as const,
  revision: (reference: string, number: number) =>
    ["document", reference.toUpperCase(), "revision", number] as const,
  review: (reference: string, number: number) =>
    ["document", reference.toUpperCase(), "review", number] as const,
  approvalEvidence: (reference: string) =>
    ["document", reference.toUpperCase(), "approval-evidence"] as const,
  approvals: (reference: string, issueId: string) =>
    ["document", reference.toUpperCase(), "approvals", issueId] as const,
};
