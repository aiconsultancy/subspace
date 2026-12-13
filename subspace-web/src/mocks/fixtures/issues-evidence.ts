import { mockBuildMarker } from "@/mocks/markers.ts";

import { pngBytes } from "./files-bytes.ts";
import {
  liveUpdatesPullRequest,
  offlineListCachePullRequest,
  publishIssueUpdatesPullRequest,
} from "./issues-pull-requests.ts";
import { issueIdFor } from "./issues.ts";
import { people, personOf } from "./people.ts";

import type { IssueEvidence } from "@/integrations/issues/types.ts";

const issueId = issueIdFor("PLAT", 31);
const evidenceId = "00000000-0000-4000-8000-000000000311";
const at = "2026-12-02T09:00:00Z";
const bytes = pngBytes(160, 96, (x, y) => [40 + x, 45 + y, 142]);

export const issueEvidenceEntry: IssueEvidence = {
  id: evidenceId,
  issueId,
  title: "Live updates reach the issue page",
  note: "The issue refreshed after a **state change**.",
  pullRequestUrl: liveUpdatesPullRequest.url,
  commitSha: "6dc8ea1",
  createdBy: personOf(people.perseus),
  updatedBy: null,
  createdAt: at,
  updatedAt: at,
  mediaRevision: 0,
  version: 1,
  canEdit: true,
  relayedCrew: null,
  source: "mcp",
  media: [
    screenshot(
      issueId,
      evidenceId,
      "00000000-0000-4000-8000-000000000320",
      "live-update-before.png",
    ),
    screenshot(
      issueId,
      evidenceId,
      "00000000-0000-4000-8000-000000000321",
      "live-update-after.png",
    ),
  ],
};

function screenshot(
  issue: string,
  entry: string,
  id: string,
  fileName: string,
) {
  return {
    id,
    fileName,
    contentType: "image/png",
    sizeBytes: bytes.length,
    sha256: mockBuildMarker,
    url: `/api/v1/issues/${issue}/evidence/${entry}/images/${id}`,
  };
}

export const issueEvidenceSeedBytes = bytes;

const linkedEvidence = [
  {
    issueId: issueIdFor("PLAT", 2),
    id: "00000000-0000-4000-8000-000000000323",
    pullRequestUrl: publishIssueUpdatesPullRequest.url,
    title: "Issue changes reach the update stream",
    note: "Creating and editing an issue both published an update.",
    date: "2026-11-21T11:00:00Z",
  },
  {
    issueId: issueIdFor("MOB", 2),
    id: "00000000-0000-4000-8000-000000000325",
    pullRequestUrl: offlineListCachePullRequest.url,
    title: "Cached lists remain readable offline",
    note: "The last loaded list stayed visible after disconnecting and reopening the app.",
    date: "2026-11-19T09:00:00Z",
  },
] as const;

export const issueEvidenceFixtures: readonly IssueEvidence[] = [
  issueEvidenceEntry,
  ...linkedEvidence.map<IssueEvidence>(
    ({ issueId: parentIssue, id, pullRequestUrl, title, note, date }) => ({
      ...issueEvidenceEntry,
      id,
      issueId: parentIssue,
      title,
      note,
      pullRequestUrl,
      commitSha: null,
      createdAt: date,
      updatedAt: date,
      createdBy: personOf(people.ada),
      source: "rest",
      media:
        pullRequestUrl === publishIssueUpdatesPullRequest.url
          ? [
              screenshot(
                parentIssue,
                id,
                "00000000-0000-4000-8000-000000000326",
                "update-stream.png",
              ),
            ]
          : [],
    }),
  ),
];
