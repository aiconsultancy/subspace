/** Query keys for issues and the lists issue pages choose from. */
import type { IssueQuery } from "./types.ts";

export const issueKeys = {
  all: ["issues"] as const,
  lists: ["issues", "list"] as const,
  list: (query: IssueQuery) => ["issues", "list", query] as const,
  counts: ["issues", "count"] as const,
  count: (query: IssueQuery) => ["issues", "count", query] as const,
  trackers: (projectKey: string | null) =>
    ["issues", "trackers", projectKey] as const,
  details: ["issues", "detail"] as const,
  detail: (key: string) => ["issues", "detail", key] as const,
  children: (key: string) => ["issues", "detail", key, "children"] as const,
  relations: (key: string) => ["issues", "detail", key, "relations"] as const,
  attachments: (key: string) =>
    ["issues", "detail", key, "attachments"] as const,
  activity: (key: string) => ["issues", "detail", key, "activity"] as const,
  threads: (key: string) => ["issues", "detail", key, "threads"] as const,
  following: (key: string) => ["issues", "detail", key, "following"] as const,
  workflow: (projectKey: string) => ["issues", "workflow", projectKey] as const,
  labels: ["issues", "labels"] as const,
  assignable: (projectKey: string) =>
    ["issues", "assignable", projectKey] as const,
  milestones: (projectKey: string) =>
    ["issues", "milestones", projectKey] as const,
  decisionKey: (id: string) => ["issues", "decisionKey", id] as const,
};
