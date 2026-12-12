/** Query keys for issues and the lists issue pages choose from. */
import type { IssueQuery } from "./types.ts";

export const issueKeys = {
  all: ["issues"] as const,
  lists: ["issues", "list"] as const,
  list: (query: IssueQuery) => ["issues", "list", query] as const,
  counts: ["issues", "count"] as const,
  count: (query: IssueQuery) => ["issues", "count", query] as const,
  allTrackers: ["issues", "trackers"] as const,
  trackers: (projectKey: string | null) =>
    ["issues", "trackers", projectKey?.toUpperCase() ?? null] as const,
  details: ["issues", "detail"] as const,
  detail: (key: string) => ["issues", "detail", key] as const,
  issueEvidence: (key: string) =>
    [...issueKeys.detail(key), "evidence"] as const,
  pullRequests: (key: string) =>
    [...issueKeys.detail(key), "pull-requests"] as const,
  children: (key: string) => ["issues", "detail", key, "children"] as const,
  relations: (key: string) => ["issues", "detail", key, "relations"] as const,
  relationsAfter: (key: string, cursor: string) =>
    ["issues", "detail", key, "relations", cursor] as const,
  attachments: (key: string) =>
    ["issues", "detail", key, "attachments"] as const,
  removedAttachments: (key: string) =>
    ["issues", "detail", key, "attachments", "removed"] as const,
  activity: (key: string) => ["issues", "detail", key, "activity"] as const,
  threads: (key: string) => ["issues", "detail", key, "threads"] as const,
  archivedThreads: (key: string, cursor?: string) =>
    [...issueKeys.detail(key), "archived-threads", cursor] as const,
  archivedReplies: (key: string, root: string, cursor?: string) =>
    [...issueKeys.detail(key), "archived-replies", root, cursor] as const,
  workflow: (projectKey: string) => ["issues", "workflow", projectKey] as const,
  labels: ["issues", "labels"] as const,
};
