import { mockBuildMarker } from "@/mocks/markers.ts";

import { pngBytes } from "./files-bytes.ts";
import { issueIdFor } from "./issues.ts";
import { people, personOf } from "./people.ts";

import type {
  IssueEvidence,
  IssuePullRequest,
} from "@/integrations/issues/types.ts";

const issueId = issueIdFor("PLAT", 31);
const evidenceId = "00000000-0000-4000-8000-000000000311";
const at = "2026-12-02T09:00:00Z";
const bytes = pngBytes(160, 96, (x, y) => [40 + x, 45 + y, 142]);

export const issueEvidencePullRequest: IssuePullRequest = {
  id: "00000000-0000-4000-8000-000000000312",
  repository: {
    owner: "marsh",
    name: "tracker",
    fullName: "marsh/tracker",
    url: "https://example.com/marsh/tracker",
  },
  number: 42,
  url: "https://example.com/marsh/tracker/pull/42",
  title: "Keep live issue updates visible",
  authorLogin: "perseus",
  state: "merged",
  isDraft: false,
  headBranch: "live-updates",
  baseBranch: "main",
  referenceKind: "closes",
  referenceSources: ["body"],
  referenceActive: true,
  completion: "merged",
  mergedAt: at,
  closedAt: at,
  githubUpdatedAt: at,
  lastObservedAt: at,
};

export const issueEvidenceEntry: IssueEvidence = {
  id: evidenceId,
  issueId,
  title: "Live updates reach the issue page",
  note: "The issue refreshed after a **state change**.",
  pullRequestUrl: issueEvidencePullRequest.url,
  commitSha: "6dc8ea1",
  createdBy: personOf(people.perseus),
  updatedBy: null,
  createdAt: at,
  updatedAt: at,
  version: 1,
  canEdit: true,
  relayedCrew: null,
  source: "mcp",
  media: ["live-update-before.png", "live-update-after.png"].map(
    (fileName, index) => {
      const id = `00000000-0000-4000-8000-00000000032${index}`;

      return {
        id,
        fileName,
        contentType: "image/png",
        sizeBytes: bytes.length,
        sha256: mockBuildMarker,
        url: `/api/v1/issues/${issueId}/evidence/${evidenceId}/images/${id}`,
      };
    },
  ),
};

export const issueEvidenceSeedBytes = bytes;

const linkedEvidence = [
  {
    issueId: issueIdFor("PLAT", 2),
    id: "00000000-0000-4000-8000-000000000323",
    pullId: "00000000-0000-4000-8000-000000000324",
    number: 39,
    title: "Issue changes reach the update stream",
    note: "Creating and editing an issue both published an update.",
    branch: "publish-issue-updates",
    date: "2026-11-21T11:00:00Z",
  },
  {
    issueId: issueIdFor("MOB", 2),
    id: "00000000-0000-4000-8000-000000000325",
    pullId: "00000000-0000-4000-8000-000000000326",
    number: 40,
    title: "Cached lists remain readable offline",
    note: "The last loaded list stayed visible after disconnecting and reopening the app.",
    branch: "offline-list-cache",
    date: "2026-11-19T09:00:00Z",
  },
] as const;

export const issueEvidenceFixtures: readonly IssueEvidence[] = [
  issueEvidenceEntry,
  ...linkedEvidence.map(
    ({ issueId: parentIssue, id, number, title, note, date }) => ({
      ...issueEvidenceEntry,
      id,
      issueId: parentIssue,
      title,
      note,
      pullRequestUrl: `${issueEvidencePullRequest.repository.url}/pull/${number}`,
      commitSha: null,
      createdAt: date,
      updatedAt: date,
      media: [],
    }),
  ),
];

export const issuePullRequestFixtures = new Map<string, IssuePullRequest>([
  [issueId, issueEvidencePullRequest],
  ...linkedEvidence.map(
    ({ issueId: parentIssue, pullId, number, title, branch, date }) =>
      [
        parentIssue,
        {
          ...issueEvidencePullRequest,
          id: pullId,
          number,
          title,
          url: `${issueEvidencePullRequest.repository.url}/pull/${number}`,
          headBranch: branch,
          mergedAt: date,
          closedAt: date,
          githubUpdatedAt: date,
          lastObservedAt: date,
        },
      ] as const,
  ),
]);
