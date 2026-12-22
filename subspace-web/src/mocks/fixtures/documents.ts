/**
 * Documents. Project documents belong to a project and have no key; issue
 * documents belong to an issue and are keyed like `PLAT-DOC-4`, with every
 * revision kept, the required reviews of each revision and the approval
 * decision of the latest one.
 */
import { designScreenshots } from "./files.ts";
import { issueIdOf } from "./issues.ts";
import { people } from "./people.ts";

import type { FixturePerson } from "./people.ts";
import type {
  DocumentReviewStatus,
  HumanApprovalItem,
  ProjectDocument,
} from "@/integrations/documents/types.ts";

export interface FixtureProjectDocument extends ProjectDocument {
  readonly projectKey: string;
}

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

export const architectureId = "00000000-0000-4000-8000-000000000901";

export const projectDocuments: readonly FixtureProjectDocument[] = [
  {
    projectKey: "PLAT",
    id: architectureId,
    title: "Platform API architecture",
    version: 3,
    revisionNumber: 3,
    archivedAt: null,
    documentType: {
      id: "00000000-0000-4000-8000-000000000951",
      name: "Architecture",
      isActive: true,
    },
    content: architecture,
  },
  {
    projectKey: "PLAT",
    id: "00000000-0000-4000-8000-000000000902",
    title: "Release checklist",
    version: 1,
    revisionNumber: 1,
    archivedAt: null,
    documentType: null,
    content: "- [ ] Load test the session store\n- [x] Agree the support rota",
  },
  {
    projectKey: "PLAT",
    id: "00000000-0000-4000-8000-000000000903",
    title: "Old onboarding notes",
    version: 2,
    revisionNumber: 2,
    archivedAt: "2026-11-15T10:00:00Z",
    documentType: null,
    content: "Replaced by the release checklist.",
  },
  {
    projectKey: "MOB",
    id: "00000000-0000-4000-8000-000000000904",
    title: "Mobile release plan",
    version: 1,
    revisionNumber: 1,
    archivedAt: null,
    documentType: null,
    content: "",
  },
];

interface RevisionSeed {
  readonly title: string;
  readonly author: FixturePerson;
  readonly createdAt: string;
  readonly content: string;
}

export interface FixtureRevision extends RevisionSeed {
  readonly number: number;
  readonly note: string | null;
}

export interface FixtureIssueDocument {
  readonly id: string;
  readonly reference: string;
  readonly issueId: string;
  readonly type: "spec" | "requirements" | "design" | "general";
  readonly subtype: string | null;
  readonly archivedAt: string | null;
  /** Oldest first. */
  readonly revisions: readonly FixtureRevision[];
  /** Required reviews by revision number; missing revisions require none. */
  readonly reviews: Readonly<
    Record<number, DocumentReviewStatus["requirements"]>
  >;
  /** The approval decision for the latest revision, if one is required. */
  readonly approval: Omit<
    HumanApprovalItem,
    "documentId" | "documentReference" | "documentType" | "title" | "revision"
  > | null;
}

/** The issue documents' ids, which decisions that approve them name. */
export const issueDocumentIds = {
  platDoc4: "00000000-0000-4000-8000-000000000a04",
  platDoc2: "00000000-0000-4000-8000-000000000a02",
  mobDoc1: "00000000-0000-4000-8000-000000000a01",
} as const;

function revisions(seeds: readonly RevisionSeed[]): FixtureRevision[] {
  return seeds.map((seed, index) => ({
    ...seed,
    number: index + 1,
    note: null,
  }));
}

function designRevision(number: number): RevisionSeed {
  return {
    title: "Session storage design",
    author: number === 1 ? people.ada : people.lynx,
    createdAt: `2026-11-${String(20 + number * 2).padStart(2, "0")}T10:00:00Z`,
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
      "# Revision",
      "",
      `This is revision ${number}.`,
      ...designScreenshots
        .filter(({ revision }) => number === revision)
        .map(({ image }) => `![${image.fileName}](subspace-media:${image.id})`),
    ].join("\n"),
  };
}

const claudeHigh = { model: "claude-opus-5-5", reasoning: "high" } as const;
const solAny = { model: "gpt-6.2-sol", reasoning: null } as const;

export const issueDocuments: readonly FixtureIssueDocument[] = [
  {
    id: issueDocumentIds.platDoc4,
    reference: "PLAT-DOC-4",
    issueId: issueIdOf("PLAT-12"),
    type: "design",
    subtype: null,
    archivedAt: null,
    revisions: revisions(
      [1, 2, 3, 4, 5].map((number) => designRevision(number)),
    ),
    reviews: {
      1: [{ ...claudeHigh, status: "missing", reviewId: null }],
      2: [{ ...claudeHigh, status: "missing", reviewId: null }],
      3: [{ ...claudeHigh, status: "missing", reviewId: null }],
      4: [
        {
          ...claudeHigh,
          status: "met",
          reviewId: "00000000-0000-4000-8000-000000000b01",
        },
        { ...solAny, status: "missing", reviewId: null },
      ],
      5: [
        {
          ...claudeHigh,
          status: "met",
          reviewId: "00000000-0000-4000-8000-000000000b02",
        },
      ],
    },
    approval: { status: "proposed", decisionReference: "D-00041-PLAT" },
  },
  {
    id: issueDocumentIds.platDoc2,
    reference: "PLAT-DOC-2",
    issueId: issueIdOf("PLAT-12"),
    type: "spec",
    subtype: "API",
    archivedAt: "2026-11-28T12:00:00Z",
    revisions: revisions([
      {
        title: "Session API",
        author: people.rui,
        createdAt: "2026-11-18T10:00:00Z",
        content: "",
      },
    ]),
    reviews: {},
    approval: null,
  },
  {
    id: issueDocumentIds.mobDoc1,
    reference: "MOB-DOC-1",
    issueId: issueIdOf("MOB-3"),
    type: "general",
    subtype: null,
    archivedAt: null,
    revisions: revisions([
      {
        title: "Offline drafts",
        author: people.rui,
        createdAt: "2026-11-26T10:00:00Z",
        content: "Drafts wait on the phone until it is back online.",
      },
    ]),
    reviews: {},
    approval: { status: "proposed", decisionReference: "D-00009-MOB" },
  },
];
