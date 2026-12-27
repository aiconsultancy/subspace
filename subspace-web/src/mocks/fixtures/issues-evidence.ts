/**
 * Evidence on the sample issues. Most completed and reviewed work has some.
 * PLAT-8, MOB-7 and WEB-13 are done without any on purpose: Project evidence
 * links to work like that.
 */
import { evidence } from "./evidence-seeds.ts";
import {
  auditEventsPullRequest,
  liveUpdatesPullRequest,
  offlineListCachePullRequest,
  passkeyPullRequest,
  publishIssueUpdatesPullRequest,
  reconnectPullRequest,
} from "./issues-pull-requests.ts";
import { webEvidenceSeeds } from "./web/evidence.ts";

import type { EvidenceSeed } from "./evidence-seeds.ts";
import type { PictureName } from "./pictures.ts";

const liveUpdates: EvidenceSeed = {
  id: "00000000-0000-4000-8000-000000000311",
  issue: "PLAT-31",
  title: "Live updates reach the issue page",
  note: "The issue refreshed after a **state change** made in another browser, without a reload. The new state showed in 0.4 seconds on average over 50 changes, and in 0.9 at worst.",
  by: "perseus",
  at: "2026-12-02T09:00:00Z",
  pullRequestUrl: liveUpdatesPullRequest.url,
  commitSha: "6dc8ea1",
  images: [
    {
      id: "00000000-0000-4000-8000-000000000320",
      picture: "board-before.png",
      fileName: "live-update-before.png",
    },
    {
      id: "00000000-0000-4000-8000-000000000321",
      picture: "board-after.png",
      fileName: "live-update-after.png",
    },
  ],
};

export const issueEvidenceEntry = evidence(liveUpdates);

const seeds: readonly EvidenceSeed[] = [
  liveUpdates,
  {
    id: "00000000-0000-4000-8000-000000000323",
    issue: "PLAT-2",
    title: "Issue changes reach the update stream",
    note: "Creating and editing an issue both published an update. I read the stream from a terminal while Rui made 20 changes on the test project; all 20 arrived, in order and once each.",
    by: "ada",
    at: "2026-11-21T11:00:00Z",
    pullRequestUrl: publishIssueUpdatesPullRequest.url,
    images: [
      {
        id: "00000000-0000-4000-8000-000000000326",
        picture: "update-stream.png",
      },
    ],
  },
  {
    id: "00000000-0000-4000-8000-000000000331",
    issue: "PLAT-3",
    title: "Queued changes arrive in order after a dropped connection",
    note: "Cut the test connection for one minute and made five changes meanwhile. The stream came back on its third try, and all five changes arrived in the order they were made.\n\n| Outage | Tries | Changes lost |\n| --- | ---: | ---: |\n| 10 seconds | 1 | 0 |\n| 1 minute | 3 | 0 |\n\nA five-minute outage is not tested yet.",
    by: "lynx",
    at: "2026-12-01T11:40:00Z",
    pullRequestUrl: reconnectPullRequest.url,
    commitSha: "b41f07c",
  },
  {
    id: "00000000-0000-4000-8000-000000000333",
    issue: "PLAT-23",
    title: "Every change writes its audit event, or neither is saved",
    note: "Ran 10,000 changes against a copy of the test database and stopped the process at random 40 times. The number of changes and of audit events matched each time.\n\nThe table grew by 210 bytes for each event, as D-00038-PLAT expected.",
    by: "perseus",
    at: "2026-11-30T15:20:00Z",
    pullRequestUrl: auditEventsPullRequest.url,
    commitSha: "e90a5d3",
  },
  {
    id: "00000000-0000-4000-8000-000000000325",
    issue: "MOB-2",
    title: "Cached lists remain readable offline",
    note: "The last loaded list stayed visible after disconnecting and reopening the app. Tried on two phones in flight mode, after a night switched off.",
    by: "ada",
    at: "2026-11-19T09:00:00Z",
    pullRequestUrl: offlineListCachePullRequest.url,
    images: [
      {
        id: "00000000-0000-4000-8000-000000000335",
        picture: "phone-offline.webp",
      },
    ],
  },
  {
    id: "00000000-0000-4000-8000-000000000336",
    issue: "MOB-12",
    title: "Signed in with a passkey on both phones",
    note: "Added a passkey, signed out, and signed in again with a fingerprint and with a face. Took 3 seconds on each phone, against 24 with a password.\n\nA phone without a screen lock still offers the password.",
    by: "rui",
    at: "2026-11-13T16:30:00Z",
    pullRequestUrl: passkeyPullRequest.url,
    images: [
      {
        id: "00000000-0000-4000-8000-000000000337",
        picture: "phone-passkey.webp",
      },
    ],
  },
  ...webEvidenceSeeds,
];

export const issueEvidenceFixtures = seeds.map((seed) => evidence(seed));

/** Which picture each evidence image shows, by the image's ID. */
export const evidencePictures: ReadonlyMap<string, PictureName> = new Map(
  seeds.flatMap(({ images = [] }) =>
    images.map(({ id, picture }) => [id, picture] as const),
  ),
);
