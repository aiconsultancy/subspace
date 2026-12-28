/**
 * Documents. Project documents belong to a project or an initiative, can be
 * linked to other projects and to issues, and have no key; issue documents
 * belong to an issue and are keyed like `PLAT-DOC-4`, with every revision
 * kept and the required reviews of each. Which revisions need a person's
 * approval follows from the project's rules and its decisions.
 */
import { architectureHistory } from "./document-revisions.ts";
import { numbered, savedOnce } from "./document-seeds.ts";
import { customTypeIds } from "./document-types.ts";
import { designScreenshots } from "./files.ts";
import { issueIdOf } from "./issues.ts";
import { initiativeIds, people, personOf } from "./people.ts";
import { webIssueDocuments, webProjectDocuments } from "./web/documents.ts";
import { webDocumentIds } from "./web/ids.ts";

import type {
  FixtureInitiativeDocument,
  FixtureIssueDocument,
  FixtureProjectDocument,
  RevisionSeed,
} from "./document-seeds.ts";

const architecture = [
  "# Platform API architecture",
  "",
  "The API keeps its state in one database. This page records how the parts fit together.",
  "",
  "## Services",
  "",
  "| Service | Owner | Notes |",
  "| --- | --- | --- |",
  "| Sessions | Platform | See PLAT-12 |",
  "| Billing exports | Platform | Waits for D-00042-PLAT |",
  "",
  "## Next steps",
  "",
  "1. Finish the session store.",
  "2. Agree the export format.",
].join("\n");

const mobilePlan = [
  "# Three steps to the app stores",
  "",
  "| Step | Date | Who |",
  "| --- | --- | --- |",
  "| Team phones | 14 December | Everyone at Marsh |",
  "| Field trial | 15 January | Twelve people who work without a signal |",
  "| App stores | 12 February | Everyone |",
  "",
  "# What the field trial has to show",
  "",
  "- Nobody loses a comment that they wrote offline (MOB-3).",
  "- Changes arrive in the order they were made (MOB-4).",
  "- People can tell what is still waiting to send (MOB-5).",
  "",
  "If one of these fails, the trial runs for two more weeks.",
].join("\n");

const launchGuide = [
  "# Before the day",
  "",
  "- Tell every team a week before it moves. Session tokens from the old service stop working on the day.",
  "- Send integrators the rate limits, once the guide is ready (PLAT-24).",
  "- Check that the help pages are ready (WEB-18).",
  "",
  "# On the day",
  "",
  "1. Move one group at a time, the smallest first.",
  "2. Read the numbers from one group before you move the next.",
  "3. If a team cannot sign in, move it back and tell Jonas.",
  "",
  "# The week after",
  "",
  "Ask each team what surprised it, and change this guide before the next group moves.",
].join("\n");

export const architectureId = "00000000-0000-4000-8000-000000000901";
export const launchPrinciplesId = "00000000-0000-4000-8000-000000000905";
export const launchGuideId = "00000000-0000-4000-8000-000000000906";
export const mobilePlanId = "00000000-0000-4000-8000-000000000904";

const archived = "2026-11-15T10:00:00Z";

export const projectDocuments: readonly FixtureProjectDocument[] = [
  {
    ...savedOnce,
    projectKey: "PLAT",
    id: architectureId,
    title: "Platform API architecture",
    version: 3,
    revisionNumber: 3,
    lastSavedAt: "2026-12-02T12:00:00Z",
    lastSavedBy: personOf(people.ada),
    documentType: {
      id: customTypeIds.architecture,
      name: "Architecture",
      isActive: true,
    },
    content: architecture,
    earlier: architectureHistory,
  },
  {
    ...savedOnce,
    projectKey: "PLAT",
    id: "00000000-0000-4000-8000-000000000902",
    title: "Release checklist",
    createdAt: "2026-11-30T16:00:00Z",
    lastSavedAt: "2026-11-30T16:00:00Z",
    content: [
      "- [ ] Load test the session store",
      "- [x] Agree the support rota",
      "- [x] Try the update stream behind the office proxy (PLAT-31)",
      "- [ ] Tell integrators when their tokens start to expire (PLAT-12)",
      "- [ ] Publish the rate limits (PLAT-24)",
    ].join("\n"),
  },
  {
    ...savedOnce,
    projectKey: "PLAT",
    id: "00000000-0000-4000-8000-000000000903",
    title: "Old onboarding notes",
    version: 2,
    revisionNumber: 2,
    archivedAt: archived,
    archivedBy: personOf(people.ada),
    content: "Replaced by the release checklist.",
  },
  {
    ...savedOnce,
    projectKey: "MOB",
    id: mobilePlanId,
    title: "Mobile release plan",
    content: mobilePlan,
  },
  ...webProjectDocuments,
];

export const initiativeDocuments: readonly FixtureInitiativeDocument[] = [
  {
    ...savedOnce,
    initiativeId: initiativeIds.platform,
    id: launchPrinciplesId,
    title: "Launch principles",
    content: [
      "What we agreed before the platform launch:",
      "",
      "- A customer never has to sign in twice because of us.",
      "- We tell integrators about a change before we make it.",
      "- We can turn off anything new without a release.",
    ].join("\n"),
  },
  {
    ...savedOnce,
    initiativeId: initiativeIds.platform,
    id: launchGuideId,
    title: "Launch guide for teams that move to the new platform",
    createdBy: personOf(people.jonas),
    createdAt: "2026-12-01T09:30:00Z",
    lastSavedAt: "2026-12-01T09:30:00Z",
    lastSavedBy: personOf(people.jonas),
    documentType: {
      id: customTypeIds.runbook,
      name: "Runbook",
      isActive: true,
    },
    content: launchGuide,
  },
];

/** The project and initiative documents linked to each issue. */
export const issueDocumentLinks: Readonly<Record<string, readonly string[]>> = {
  "PLAT-12": [
    architectureId,
    launchGuideId,
    "00000000-0000-4000-8000-000000000903",
  ],
  "PLAT-14": [architectureId],
  "PLAT-41": [architectureId],
  "WEB-1": [webDocumentIds.brief, webDocumentIds.billing],
  "WEB-3": [webDocumentIds.brief, webDocumentIds.billing],
  "WEB-10": [webDocumentIds.brief],
  "WEB-18": [webDocumentIds.supportGuide],
  "WEB-19": [webDocumentIds.brief, webDocumentIds.supportGuide, launchGuideId],
  "WEB-24": [webDocumentIds.brief],
};

/** The issue documents' ids, which decisions that approve them name. */
export const issueDocumentIds = {
  platDoc4: "00000000-0000-4000-8000-000000000a04",
  platDoc2: "00000000-0000-4000-8000-000000000a02",
  mobDoc1: "00000000-0000-4000-8000-000000000a01",
} as const;

/** What each round of the session storage design added, and why. */
const designRounds = [
  { note: "First draft.", lines: [] },
  {
    note: "Adds what happens to people who are signed in during the change.",
    lines: [
      "# Moving over",
      "",
      "For one day the API reads both stores and writes only the new one. Nobody has to sign in again.",
    ],
  },
  {
    note: "Says how long a session lasts, as agreed on PLAT-12.",
    lines: [
      "# How long a session lasts",
      "",
      "| Session | Ends after |",
      "| --- | --- |",
      "| A person's browser or phone | 30 days without use |",
      "| An agent's token | The date on the token (PLAT-12) |",
    ],
  },
  {
    note: "First drawing of the page where people see their sessions.",
    lines: [
      "# What people see",
      "",
      "Security lists where they are signed in, and lets them sign out everywhere.",
    ],
  },
  {
    note: "Names devices and places in place of IDs and addresses, and adds one page for each session.",
    lines: [
      "# What people see",
      "",
      "Security says which device, where, and when it was last used. A place they have not used before is marked. They can sign out one device or all the others.",
    ],
  },
] as const;

function designRevision(number: number): RevisionSeed {
  // The moving-over plan and the lifetimes stay in every later round.
  const kept = designRounds.slice(0, Math.min(number, 3));
  const round = designRounds[number - 1];

  return {
    title: "Session storage design",
    author: number === 1 ? people.ada : people.lynx,
    createdAt: `2026-11-${String(20 + number * 2).padStart(2, "0")}T10:00:00Z`,
    note: round?.note ?? null,
    content: [
      "# Summary",
      "",
      "Sessions move from memory to the database, so a restart no longer signs everyone out. It follows the decisions on PLAT-12.",
      "",
      "# How it works",
      "",
      "1. The API writes a session row at sign-in.",
      "2. Each request reads the row by its token.",
      "3. Rows expire after 30 days without use.",
      "",
      ...kept.flatMap(({ lines }) =>
        lines.length === 0 ? [] : [...lines, ""],
      ),
      ...(number > 3 && round ? [...round.lines, ""] : []),
      ...designScreenshots
        .filter(({ revision }) => number === revision)
        .flatMap(({ image }) => [
          `![${image.fileName}](subspace-media:${image.id})`,
          "",
        ]),
    ]
      .join("\n")
      .trimEnd(),
  };
}

const sessionApi = [
  "# Summary",
  "",
  "How people and agents sign in, see their sessions and sign out.",
  "",
  "# Requests",
  "",
  "- `POST /v1/sessions` signs in and returns a token.",
  "- `GET /v1/sessions` lists the person's sessions.",
  "- `DELETE /v1/sessions/{id}` signs one out.",
].join("\n");

const offlineDrafts = [
  "Drafts wait on the phone until it is back online.",
  "",
  "# What happens to a comment written offline",
  "",
  "1. The app saves it on the phone at once, and marks it **Waiting to send**.",
  "2. When the signal is back, it sends the drafts oldest first.",
  "3. The mark goes away when the server has the comment.",
  "",
  "# When something is in the way",
  "",
  "| What happened meanwhile | What the app does |",
  "| --- | --- |",
  "| The issue was archived | Keeps the draft, and says why it was not sent |",
  "| The thread was deleted | Sends the comment to the issue, on its own |",
  "| The person lost access | Keeps the draft on the phone for 30 days |",
  "",
  "A draft is never thrown away without asking.",
].join("\n");

const reviewer = { model: "Example reviewer", reasoning: "high" } as const;
const planner = { model: "Example planner", reasoning: null } as const;

export const issueDocuments: readonly FixtureIssueDocument[] = [
  {
    id: issueDocumentIds.platDoc4,
    reference: "PLAT-DOC-4",
    issueId: issueIdOf("PLAT-12"),
    type: "design",
    subtype: null,
    archivedAt: null,
    revisions: numbered(
      [1, 2, 3, 4, 5].map((number) => designRevision(number)),
    ),
    reviews: {
      1: [{ ...reviewer, status: "missing", reviewId: null }],
      2: [{ ...reviewer, status: "missing", reviewId: null }],
      3: [{ ...reviewer, status: "missing", reviewId: null }],
      4: [
        {
          ...reviewer,
          status: "met",
          reviewId: "00000000-0000-4000-8000-000000000b01",
        },
        { ...planner, status: "missing", reviewId: null },
      ],
      5: [
        {
          ...reviewer,
          status: "met",
          reviewId: "00000000-0000-4000-8000-000000000b02",
        },
      ],
    },
  },
  {
    id: issueDocumentIds.platDoc2,
    reference: "PLAT-DOC-2",
    issueId: issueIdOf("PLAT-12"),
    type: "spec",
    subtype: "API",
    archivedAt: "2026-11-28T12:00:00Z",
    revisions: numbered([
      {
        title: "Session API",
        author: people.rui,
        createdAt: "2026-11-16T09:30:00Z",
        content: sessionApi,
      },
    ]),
    reviews: {},
  },
  {
    id: issueDocumentIds.mobDoc1,
    reference: "MOB-DOC-1",
    issueId: issueIdOf("MOB-3"),
    type: "general",
    subtype: null,
    archivedAt: null,
    revisions: numbered([
      {
        title: "Offline drafts",
        author: people.rui,
        createdAt: "2026-11-26T10:00:00Z",
        content: offlineDrafts,
      },
    ]),
    reviews: {},
  },
  ...webIssueDocuments,
];
