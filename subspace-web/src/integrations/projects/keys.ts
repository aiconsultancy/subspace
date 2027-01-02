import { projectReads } from "./read-keys.ts";

/**
 * Query keys for projects. The directory is one key of its own: the live
 * stream depends on it, so `app/services.ts` watches exactly that key.
 * Everything read about one project sits under `project(key)`, so one
 * invalidation refreshes the project's pages; every project's reads sit
 * under `perProject`.
 */
export const projectKeys = {
  ...projectReads,
  reviews: (reference: string) =>
    [...projectReads.project(reference), "review-requirements"] as const,
  codeReviews: (reference: string) =>
    [...projectReads.project(reference), "code-reviews"] as const,
  candidates: (reference: string) =>
    [...projectReads.project(reference), "approval-candidates"] as const,
  progress: (projectKey: string) =>
    [...projectKeys.project(projectKey), "progress"] as const,
  attachments: (projectKey: string) =>
    [...projectKeys.project(projectKey), "attachments"] as const,
};
