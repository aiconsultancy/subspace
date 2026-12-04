/**
 * Query keys for documents. Project documents sit under the project's key,
 * so a project refresh covers them; issue documents under the reference.
 */
export const documentKeys = {
  projectList: (projectKey: string) =>
    ["project", projectKey.toUpperCase(), "documents"] as const,
  projectDocument: (projectKey: string, documentId: string) =>
    ["project", projectKey.toUpperCase(), "document", documentId] as const,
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
  issue: (reference: string, issueId: string) =>
    ["document", reference.toUpperCase(), "issue", issueId] as const,
  approvals: (reference: string, issueId: string) =>
    ["document", reference.toUpperCase(), "approvals", issueId] as const,
};
