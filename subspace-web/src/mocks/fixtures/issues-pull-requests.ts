/** Pull requests linked to the sample issues. */
import {
  pullRequest as anyPullRequest,
  repository,
} from "./pull-request-seeds.ts";
import { webIssuePullRequests } from "./web/pull-requests.ts";

import type { IssuePullRequest } from "@/integrations/issues/types.ts";

const tracker = repository("tracker");

function pullRequest(fields: Parameters<typeof anyPullRequest>[0]) {
  return anyPullRequest(fields, tracker);
}

export const publishIssueUpdatesPullRequest = pullRequest({
  id: "00000000-0000-4000-8000-000000000324",
  number: 39,
  title: "Issue changes reach the update stream",
  headBranch: "publish-issue-updates",
  state: "merged",
  at: "2026-11-21T11:00:00Z",
  completion: "merged",
});

export const offlineListCachePullRequest = pullRequest({
  id: "00000000-0000-4000-8000-000000000326",
  number: 40,
  title: "Cached lists remain readable offline",
  headBranch: "offline-list-cache",
  state: "merged",
  at: "2026-11-19T09:00:00Z",
  completion: "merged",
});

export const liveUpdatesPullRequest = pullRequest({
  id: "00000000-0000-4000-8000-000000000312",
  number: 42,
  title: "Keep live issue updates visible",
  headBranch: "live-updates",
  state: "merged",
  at: "2026-12-02T09:00:00Z",
  completion: "merged",
});

export const reconnectPullRequest = pullRequest({
  id: "00000000-0000-4000-8000-000000000327",
  number: 43,
  title: "Back off before reconnecting the update stream",
  headBranch: "stream-reconnect-backoff",
  state: "open",
  at: "2026-12-02T16:45:00Z",
});

export const auditEventsPullRequest = pullRequest({
  id: "00000000-0000-4000-8000-000000000332",
  number: 41,
  title: "Write audit events with the change they record",
  headBranch: "audit-events",
  state: "merged",
  at: "2026-11-30T15:55:00Z",
  completion: "merged",
});

export const passkeyPullRequest = pullRequest({
  id: "00000000-0000-4000-8000-000000000334",
  number: 36,
  title: "Sign in with a passkey",
  headBranch: "passkey-sign-in",
  author: "rui",
  state: "merged",
  at: "2026-11-14T08:50:00Z",
  completion: "merged",
});

/** Pull request records linked to sample issues, keyed by issue identifier. */
export const issuePullRequests: Readonly<
  Record<string, readonly IssuePullRequest[] | undefined>
> = {
  "PLAT-2": [publishIssueUpdatesPullRequest],
  "PLAT-3": [reconnectPullRequest],
  "PLAT-4": [
    pullRequest({
      id: "00000000-0000-4000-8000-000000000328",
      number: 46,
      title: "Refresh watched lists in the background",
      headBranch: "refresh-watched-lists",
      state: "open",
      at: "2026-12-03T10:05:00Z",
    }),
    pullRequest({
      id: "00000000-0000-4000-8000-000000000329",
      number: 45,
      title: "Keep list rows visible during refresh",
      headBranch: "preserve-list-rows",
      state: "merged",
      at: "2026-12-01T10:00:00Z",
    }),
    pullRequest({
      id: "00000000-0000-4000-8000-000000000330",
      number: 44,
      title: "Prototype refreshing lists on every update",
      headBranch: "prototype-list-refresh",
      state: "closed",
      at: "2026-11-26T14:00:00Z",
    }),
  ],
  "PLAT-23": [auditEventsPullRequest],
  "PLAT-31": [liveUpdatesPullRequest],
  "MOB-2": [offlineListCachePullRequest],
  "MOB-12": [passkeyPullRequest],
  ...webIssuePullRequests,
};
