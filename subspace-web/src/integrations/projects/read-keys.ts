/** Only these keys are needed before a project page loads. */
export const projectReads = {
  directory: ["projects", "directory"] as const,
  perProject: ["projects", "project"] as const,
  documentTypes: ["projects", "document-types"] as const,
  project: (key: string) => ["projects", "project", key.toUpperCase()] as const,
  detail: (projectKey: string) =>
    [...projectReads.project(projectKey), "detail"] as const,
};
