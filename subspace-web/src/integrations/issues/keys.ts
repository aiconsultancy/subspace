/** Query keys for issues and the lists issue pages choose from. */
import { issueReads } from "./read-keys.ts";

import type { QueryKey } from "@tanstack/react-query";
import type { IssueQuery } from "./types.ts";

const childList = "children";

export const issueKeys = {
  all: ["issues"] as const,
  lists: ["issues", "list"] as const,
  list: (query: IssueQuery) => ["issues", "list", query] as const,
  counts: ["issues", "count"] as const,
  count: (query: IssueQuery) => ["issues", "count", query] as const,
  allTrackers: ["issues", "trackers"] as const,
  trackers: (projectKey: string | null) =>
    ["issues", "trackers", projectKey?.toUpperCase() ?? null] as const,
  details: issueReads,
  detail: (key: string) => [...issueReads, key] as const,
  issueEvidence: (key: string) =>
    [...issueKeys.detail(key), "evidence"] as const,
  issueEvidenceEntry: (key: string, evidenceId: string) =>
    [...issueKeys.detail(key), "evidence-entry", evidenceId] as const,
  pullRequests: (key: string) =>
    [...issueKeys.detail(key), "pull-requests"] as const,
  children: (key: string) => [...issueKeys.detail(key), childList] as const,
  relations: (key: string) => ["issues", "detail", key, "relations"] as const,
  relationsAfter: (key: string, cursor: string) =>
    ["issues", "detail", key, "relations", cursor] as const,
  designProposals: (key: string) =>
    [...issueKeys.detail(key), "design-proposals"] as const,
  designs: (key: string) => [...issueKeys.detail(key), "designs"] as const,
  documents: (key: string) => [...issueKeys.detail(key), "documents"] as const,
  images: (key: string) => [...issueKeys.detail(key), "images"] as const,
  attachments: (key: string) =>
    ["issues", "detail", key, "attachments"] as const,
  removedAttachments: (key: string) =>
    ["issues", "detail", key, "attachments", "removed"] as const,
  activity: (key: string) => ["issues", "detail", key, "activity"] as const,
  threads: (key: string) => ["issues", "detail", key, "threads"] as const,
  archivedThreads: (key: string) =>
    [...issueKeys.threads(key), "archived"] as const,
  workflow: (projectKey: string) => ["issues", "workflow", projectKey] as const,
  labels: ["issues", "labels"] as const,
};

/** Order appears in the issue detail itself and in the extended child list.
 * Leave independent reads, such as comments and attachments, alone. */
export const issueOrderReads = {
  queryKey: issueKeys.details,
  predicate: ({ queryKey }: { queryKey: QueryKey }) =>
    queryKey.length === issueKeys.details.length + 1 ||
    (queryKey.length === issueKeys.details.length + 2 &&
      queryKey.at(-1) === childList),
};
