/**
 * Query keys for one project's pages. They start with "project" (not
 * "projects", the directory's prefix), so refreshing them never restarts
 * the live stream; everything for a project sits under `project(key)`.
 */
export const projectPageKeys = {
  project: (projectKey: string) =>
    ["project", projectKey.toUpperCase()] as const,
  detail: (projectKey: string) =>
    ["project", projectKey.toUpperCase(), "detail"] as const,
  trackers: (projectKey: string) =>
    ["project", projectKey.toUpperCase(), "trackers"] as const,
  progress: (projectKey: string) =>
    ["project", projectKey.toUpperCase(), "progress"] as const,
};
