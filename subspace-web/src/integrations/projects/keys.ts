/**
 * Query keys for projects. The directory is one key of its own: the live
 * stream depends on it, so `app/services.ts` watches exactly that key.
 * Everything read about one project sits under `project(key)`, so one
 * invalidation refreshes the project's pages; every project's reads sit
 * under `perProject`.
 */
export const projectKeys = {
  directory: ["projects", "directory"] as const,
  perProject: ["projects", "project"] as const,
  project: (projectKey: string) =>
    ["projects", "project", projectKey.toUpperCase()] as const,
  detail: (projectKey: string) =>
    [...projectKeys.project(projectKey), "detail"] as const,
  progress: (projectKey: string) =>
    [...projectKeys.project(projectKey), "progress"] as const,
  attachments: (projectKey: string) =>
    [...projectKeys.project(projectKey), "attachments"] as const,
};
