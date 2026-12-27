/** What a sample evidence entry holds, and the helper that builds one. */
import { mockBuildMarker } from "@/mocks/markers.ts";

import { issueIdOf } from "./issues.ts";
import { people, personOf } from "./people.ts";
import { picture } from "./pictures.ts";

import type { IssueEvidence } from "@/integrations/issues/types.ts";
import type { PersonKey } from "./issues.ts";
import type { PictureName } from "./pictures.ts";

export interface EvidenceImageSeed {
  readonly id: string;
  readonly picture: PictureName;
  /** The name it was uploaded under; the picture's own by default. */
  readonly fileName?: string;
}

export interface EvidenceSeed {
  readonly id: string;
  /** The issue's key. */
  readonly issue: string;
  readonly title: string;
  /** Markdown: what was checked, on what, and the result. */
  readonly note: string;
  readonly by: PersonKey;
  readonly at: string;
  readonly pullRequestUrl?: string;
  readonly commitSha?: string;
  readonly images?: readonly EvidenceImageSeed[];
}

export function evidence(seed: EvidenceSeed): IssueEvidence {
  const issueId = issueIdOf(seed.issue);
  const author = people[seed.by];

  return {
    id: seed.id,
    issueId,
    title: seed.title,
    note: seed.note,
    pullRequestUrl: seed.pullRequestUrl ?? null,
    commitSha: seed.commitSha ?? null,
    createdBy: personOf(author),
    updatedBy: null,
    createdAt: seed.at,
    updatedAt: seed.at,
    mediaRevision: 0,
    version: 1,
    canEdit: true,
    relayedCrew: null,
    source: author.kind === "agent" ? "mcp" : "rest",
    media: (seed.images ?? []).map((image) => {
      const { contentType, sizeBytes } = picture(image.picture);

      return {
        id: image.id,
        fileName: image.fileName ?? image.picture,
        contentType,
        sizeBytes,
        sha256: mockBuildMarker,
        url: `/api/v1/issues/${issueId}/evidence/${seed.id}/images/${image.id}`,
      };
    }),
  };
}
