/**
 * Sample decisions in PLAT, MOB and the archived LEG project: proposals with
 * and without options, design and document approvals, and every outcome.
 * The mock store (`handlers/decisions.ts`) copies them and works out what
 * the signed-in persona may see and do.
 */
import { legacyDecisions } from "./decisions-legacy.ts";
import { issueDocumentIds } from "./documents.ts";
import { issueIdOf, issueSeeds } from "./issues.ts";
import { people } from "./people.ts";

import type {
  ApprovalProgress,
  ChatAnswerSource,
  DecisionChoices,
  DecisionDetail,
  DecisionStatus,
  EvidenceKind,
} from "@/integrations/decisions/types.ts";

/** A linked issue, with what the scope rules and assignment need. */
export interface FixtureLink {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly ownerId: string | null;
}

export interface FixtureRevision {
  readonly number: number;
  readonly savedAt: string;
  readonly savedById: string;
  readonly changedFields: readonly string[];
}

export interface FixtureDecision {
  readonly id: string;
  readonly identifier: string;
  readonly projectKey: string;
  readonly title: string;
  readonly status: DecisionStatus;
  readonly decidedOn: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly decision: string;
  readonly why: string;
  readonly context: string;
  readonly alternatives: string;
  readonly implications: string;
  readonly choices: DecisionChoices | null;
  /** An approval's reviewer rule and votes, when the project sets one. */
  readonly approvalProgress: ApprovalProgress | null;
  readonly selectedOptionId: string | null;
  readonly customAnswer?: string | null;
  readonly answerChanges?: DecisionDetail["answerChanges"];
  readonly answerNotes: string | null;
  readonly chatAnswerSource: ChatAnswerSource | null;
  readonly answeredAt: string | null;
  readonly answeredById: string | null;
  readonly withdrawalReason: string | null;
  readonly madeByType: "human" | "agent";
  readonly madeById: string | null;
  readonly agentRank: "rearAdmiral" | "captain" | "crew" | null;
  readonly agentModel: string | null;
  readonly evidenceKind: EvidenceKind | null;
  readonly evidenceReference: string | null;
  readonly evidenceExcerpt: string | null;
  readonly recordedById: string;
  readonly assigneeId: string | null;
  readonly primaryIssueId: string | null;
  readonly requiredApproverId: string | null;
  readonly supersedesId: string | null;
  readonly supersededById: string | null;
  readonly links: readonly FixtureLink[];
  readonly tags: readonly string[];
  readonly version: number;
  readonly revisions: readonly FixtureRevision[];
}

/** Fixture IDs: decisions 4xx. */
function uuid(block: number, sequence: number) {
  return `00000000-0000-4000-8000-000000${String(block)}${String(sequence).padStart(3, "0")}`;
}

/** The version of PLAT's design reviewer rule. */
export const designRuleVersion = "00000000-0000-4000-8000-000000004900";

export function decisionId(sequence: number) {
  return uuid(4, sequence);
}

/** A linked issue as the issue fixtures have it, so its key, title and owner agree. */
function link(key: string): FixtureLink {
  const seed = issueSeeds.find((issue) => issue.key === key);
  const owner = seed?.owner === undefined ? "ada" : seed.owner;

  return {
    id: issueIdOf(key),
    identifier: key,
    title: seed?.title ?? key,
    ownerId: owner === null ? null : people[owner].id,
  };
}

/** Issues that decisions link to, by key. */
export const linkedIssues = {
  plat12: link("PLAT-12"),
  plat17: link("PLAT-17"),
  plat23: link("PLAT-23"),
  plat24: link("PLAT-24"),
  plat25: link("PLAT-25"),
  plat31: link("PLAT-31"),
  mob2: link("MOB-2"),
  mob3: link("MOB-3"),
  mob7: link("MOB-7"),
} as const;

const paginationAnswer =
  "Use cursors for live lists and offsets for frozen exports.";

const paginationComment = "Keep the existing export links working.";

const perseus = people.perseus.id;
const lynx = people.lynx.id;
const ada = people.ada.id;
const rui = people.rui.id;

function logged(at: string, by: string): FixtureRevision {
  return { number: 1, savedAt: at, savedById: by, changedFields: ["created"] };
}

function then(
  number: number,
  at: string,
  by: string,
  changedFields: readonly string[],
): FixtureRevision {
  return { number, savedAt: at, savedById: by, changedFields };
}

type Spec = Pick<
  FixtureDecision,
  "identifier" | "projectKey" | "title" | "status" | "decidedOn" | "decision"
> &
  Partial<FixtureDecision> & { readonly sequence: number };

function decision(spec: Spec): FixtureDecision {
  const createdAt = spec.createdAt ?? `${spec.decidedOn}T10:00:00Z`;
  const recordedById = spec.recordedById ?? spec.madeById ?? ada;
  const revisions = spec.revisions ?? [logged(createdAt, recordedById)];
  const last = revisions.at(-1);

  return {
    id: decisionId(spec.sequence),
    createdAt,
    updatedAt: last?.savedAt ?? createdAt,
    why: "",
    context: "",
    alternatives: "",
    implications: "",
    choices: null,
    approvalProgress: null,
    selectedOptionId: null,
    answerNotes: null,
    chatAnswerSource: null,
    answeredAt: null,
    answeredById: null,
    withdrawalReason: null,
    madeByType: "human",
    madeById: ada,
    agentRank: null,
    agentModel: null,
    evidenceKind: "meeting",
    evidenceReference: "Weekly platform review",
    evidenceExcerpt: null,
    recordedById,
    assigneeId: null,
    primaryIssueId: null,
    requiredApproverId: null,
    supersedesId: null,
    supersededById: null,
    links: [],
    tags: [],
    revisions,
    version: revisions.length,
    ...spec,
  };
}

function agentMade(id: string, rank: "captain" | "crew") {
  return {
    madeByType: "agent",
    madeById: id,
    recordedById: id,
    agentRank: rank,
    agentModel: "example-model-2",
    evidenceKind: null,
    evidenceReference: null,
  } as const;
}

const current: readonly FixtureDecision[] = [
  decision({
    sequence: 42,
    identifier: "D-00042-PLAT",
    projectKey: "PLAT",
    title: "Rotate agent API tokens every 30 days",
    status: "proposed",
    decidedOn: "2026-12-02",
    ...agentMade(perseus, "captain"),
    decision:
      "Agents get API tokens that expire after **30 days**, as PLAT-12 proposes.\n\n## What changes\n\n- Tokens carry their expiry.\n- The account menu shows it (PLAT-17).\n- The update stream (PLAT-31) reads the new tokens.",
    why: "A leaked token stays useful for months today.",
    choices: {
      options: [
        {
          id: "thirty-days",
          label: "Expire after 30 days",
          description:
            "Agents renew their tokens on their own; people see the date.",
        },
        {
          id: "on-demand",
          label: "Rotate on demand only",
          description: "Keep tokens until someone revokes them.",
          notes: "optional",
        },
        {
          id: "seven-days",
          label: "Expire after 7 days",
          description: "Shorter, with more renewals.",
          notes: "required",
        },
      ],
      recommendedOptionId: "thirty-days",
    },
    links: [
      linkedIssues.plat12,
      linkedIssues.plat17,
      linkedIssues.plat31,
      linkedIssues.mob7,
    ],
    tags: ["auth", "tokens"],
  }),
  decision({
    sequence: 41,
    identifier: "D-00041-PLAT",
    projectKey: "PLAT",
    title: "Sign off the session storage design (PLAT-DOC-4 revision 5)",
    status: "proposed",
    decidedOn: "2026-12-01",
    ...agentMade(lynx, "crew"),
    recordedById: perseus,
    decision:
      "PLAT-DOC-4 revision 5 is ready for sign-off. It keeps sessions in the database, so a restart signs nobody out.",
    choices: {
      options: [
        { id: "approve-design", label: "Sign off revision 5" },
        {
          id: "request-changes",
          label: "Ask for changes",
          description: "Say what to change; a new revision follows.",
        },
      ],
      recommendedOptionId: "approve-design",
      designApproval: {
        issueId: linkedIssues.plat12.id,
        documentId: issueDocumentIds.platDoc4,
        documentRevision: 5,
        documentReference: "PLAT-DOC-4",
      },
    },
    // Any one of the project's design reviewers signs it off.
    approvalProgress: {
      mode: "any",
      approvers: [ada, rui],
      ruleVersion: designRuleVersion,
      approvedBy: [],
    },
    links: [linkedIssues.plat12],
    primaryIssueId: linkedIssues.plat12.id,
    tags: ["design"],
  }),
  decision({
    sequence: 32,
    identifier: "D-00032-PLAT",
    projectKey: "PLAT",
    title: "Sign off the session storage design (PLAT-DOC-4 revision 3)",
    status: "accepted",
    decidedOn: "2026-11-27",
    ...agentMade(lynx, "crew"),
    recordedById: perseus,
    decision: "Sign off the published session storage design in revision 3.",
    choices: {
      options: [
        { id: "approve-design", label: "Sign off revision 3" },
        { id: "request-changes", label: "Ask for changes" },
      ],
      recommendedOptionId: "approve-design",
      designApproval: {
        issueId: linkedIssues.plat12.id,
        documentId: issueDocumentIds.platDoc4,
        documentRevision: 3,
        documentReference: "PLAT-DOC-4",
      },
    },
    selectedOptionId: "approve-design",
    answeredAt: "2026-11-27T14:00:00Z",
    answeredById: ada,
    answerNotes:
      "Approved the session retention and expiry rules in this revision.",
    links: [linkedIssues.plat12],
  }),
  decision({
    sequence: 40,
    identifier: "D-00040-PLAT",
    projectKey: "PLAT",
    title: "Keep audit events for 400 days",
    status: "proposed",
    decidedOn: "2026-11-30",
    ...agentMade(perseus, "captain"),
    decision:
      "Audit events stay for **400 days**, then they are deleted.\n\nA year and a month covers yearly reviews that start late.",
    implications: "The audit table grows to about 40 million rows.",
    assigneeId: ada,
    links: [linkedIssues.plat12, linkedIssues.plat23, linkedIssues.plat25],
    revisions: [
      logged("2026-11-30T09:12:00Z", perseus),
      then(2, "2026-11-30T11:40:00Z", ada, ["assigneeId"]),
    ],
  }),
  decision({
    sequence: 39,
    identifier: "D-00039-PLAT",
    projectKey: "PLAT",
    title: "Publish the rate limits in the API guide",
    status: "proposed",
    decidedOn: "2026-11-29",
    ...agentMade(perseus, "captain"),
    decision: "List every rate limit in the guide that PLAT-24 writes.",
    assigneeId: rui,
    links: [linkedIssues.plat24],
    primaryIssueId: linkedIssues.plat24.id,
  }),
  decision({
    sequence: 38,
    identifier: "D-00038-PLAT",
    projectKey: "PLAT",
    title: "Store audit events in PostgreSQL",
    status: "accepted",
    decidedOn: "2026-11-26",
    madeById: rui,
    recordedById: rui,
    decision:
      "Audit events go in their own PostgreSQL table, written in the same transaction as the change.",
    why: "One database is simpler to run and back up than a second store.",
    context: "PLAT-23 needs somewhere to keep the events.",
    alternatives: "- A log service\n- Files in object storage",
    implications: "Backups grow by about 2 GB a month.",
    evidenceKind: "teamsMessage",
    evidenceReference: "https://chat.example.com/platform/thread/1182",
    evidenceExcerpt: "Agreed: one table, same transaction.",
    answerNotes: "Agreed. Index by project and time.",
    answeredAt: "2026-11-26T15:02:00Z",
    answeredById: ada,
    supersedesId: decisionId(31),
    links: [linkedIssues.plat23],
    tags: ["audit", "storage"],
    revisions: [
      logged("2026-11-26T10:00:00Z", rui),
      then(2, "2026-11-26T15:02:00Z", ada, ["status", "answerNotes"]),
    ],
  }),
  decision({
    sequence: 37,
    identifier: "D-00037-PLAT",
    projectKey: "PLAT",
    title: "Drop XML responses from the API",
    status: "rejected",
    decidedOn: "2026-11-24",
    madeById: rui,
    recordedById: rui,
    decision: "The API answers JSON only.",
    evidenceKind: "subspaceComment",
    evidenceReference: "PLAT-10 comment",
    answeredAt: "2026-11-25T09:30:00Z",
    answeredById: ada,
    answerNotes: "Two integrations still read XML. Not before March.",
    revisions: [
      logged("2026-11-24T10:00:00Z", rui),
      then(2, "2026-11-25T09:30:00Z", ada, ["status", "answerNotes"]),
    ],
  }),
  decision({
    sequence: 36,
    identifier: "D-00036-PLAT",
    projectKey: "PLAT",
    title: "Move the API to a second region",
    status: "withdrawn",
    decidedOn: "2026-11-20",
    ...agentMade(perseus, "captain"),
    decision: "Run a second copy of the API in another region.",
    withdrawalReason: "Out of scope until the launch is done.",
    answeredAt: "2026-11-21T08:15:00Z",
    answeredById: ada,
    revisions: [
      logged("2026-11-20T10:00:00Z", perseus),
      then(2, "2026-11-21T08:15:00Z", ada, ["status", "withdrawalReason"]),
    ],
  }),
  decision({
    sequence: 35,
    identifier: "D-00035-PLAT",
    projectKey: "PLAT",
    title: "Page lists with cursors, not offsets",
    status: "accepted",
    decidedOn: "2026-11-18",
    ...agentMade(perseus, "captain"),
    decision: "Every list endpoint pages with an opaque cursor.",
    choices: {
      options: [
        { id: "cursor", label: "Opaque cursors" },
        { id: "offset", label: "Offsets" },
      ],
      recommendedOptionId: "cursor",
    },
    customAnswer: paginationAnswer,
    answerNotes: paginationComment,
    answerChanges: [
      {
        id: uuid(5, 35),
        from: {
          status: "accepted",
          selectedOptionId: "cursor",
          optionLabel: "Opaque cursors",
          answerNotes: "Apply to all lists.",
        },
        to: {
          status: "accepted",
          selectedOptionId: null,
          optionLabel: null,
          customAnswer: paginationAnswer,
          answerNotes: paginationComment,
        },
        reason: "Export readers need to jump to a specific page.",
        changedBy: {
          userId: ada,
          displayName: people.ada.displayName,
          available: true,
          kind: "human",
        },
        changedAt: "2026-11-19T10:15:00Z",
      },
    ],
    answeredAt: "2026-11-19T10:15:00Z",
    answeredById: ada,
    revisions: [
      logged("2026-11-18T10:00:00Z", perseus),
      then(2, "2026-11-18T14:02:00Z", rui, [
        "status",
        "selectedOptionId",
        "answerNotes",
      ]),
      then(3, "2026-11-19T10:15:00Z", ada, [
        "answerChange",
        "selectedOptionId",
        "customAnswer",
        "answerNotes",
      ]),
    ],
  }),
  decision({
    sequence: 34,
    identifier: "D-00034-PLAT",
    projectKey: "PLAT",
    title: "Sign off the session API spec (PLAT-DOC-2 revision 1)",
    status: "accepted",
    decidedOn: "2026-11-16",
    ...agentMade(lynx, "crew"),
    recordedById: perseus,
    decision: "PLAT-DOC-2 revision 1 is ready for sign-off.",
    choices: {
      options: [
        { id: "approve-document", label: "Sign off revision 1" },
        { id: "request-changes", label: "Ask for changes" },
      ],
      recommendedOptionId: "approve-document",
      documentApproval: {
        issueId: linkedIssues.plat12.id,
        documentId: issueDocumentIds.platDoc2,
        documentRevision: 1,
        documentReference: "PLAT-DOC-2",
      },
    },
    selectedOptionId: "approve-document",
    answeredAt: "2026-11-17T09:00:00Z",
    answeredById: ada,
    links: [linkedIssues.plat12],
    primaryIssueId: linkedIssues.plat12.id,
    revisions: [
      logged("2026-11-16T10:00:00Z", perseus),
      then(2, "2026-11-17T09:00:00Z", ada, ["status", "selectedOptionId"]),
    ],
  }),
  decision({
    sequence: 33,
    identifier: "D-00033-PLAT",
    projectKey: "PLAT",
    title: "Answer questions in Slack as well as IRC",
    status: "accepted",
    decidedOn: "2026-11-12",
    ...agentMade(perseus, "captain"),
    decision: "Agents may ask and take answers in Slack too.",
    choices: {
      options: [
        { id: "both", label: "IRC and Slack" },
        { id: "irc", label: "IRC only" },
      ],
      recommendedOptionId: "both",
    },
    selectedOptionId: "both",
    chatAnswerSource: {
      kind: "slackMessage",
      reference: "https://chat.example.com/archives/C000/p1700000000",
    },
    answeredAt: "2026-11-12T16:20:00Z",
    answeredById: ada,
    revisions: [
      logged("2026-11-12T10:00:00Z", perseus),
      then(2, "2026-11-12T16:20:00Z", ada, [
        "status",
        "selectedOptionId",
        "chatAnswerSource",
      ]),
    ],
  }),
  decision({
    sequence: 31,
    identifier: "D-00031-PLAT",
    projectKey: "PLAT",
    title: "Keep audit events in log files",
    status: "superseded",
    decidedOn: "2026-10-30",
    madeById: ada,
    decision: "Write audit events to rotating log files.",
    answeredAt: "2026-10-30T12:00:00Z",
    answeredById: ada,
    supersededById: decisionId(38),
    revisions: [
      logged("2026-10-30T10:00:00Z", ada),
      then(2, "2026-11-26T10:00:00Z", rui, ["supersededById"]),
    ],
  }),
  decision({
    sequence: 112,
    identifier: "D-00012-MOB",
    projectKey: "MOB",
    title: "Cache the issue list for offline reading",
    status: "proposed",
    decidedOn: "2026-12-01",
    ...agentMade(lynx, "crew"),
    recordedById: perseus,
    decision: "The app keeps the last issue list it read, for MOB-2.",
    links: [linkedIssues.mob2],
  }),
  decision({
    sequence: 111,
    identifier: "D-00011-MOB",
    projectKey: "MOB",
    title: "Use the platform's tokens in the app",
    status: "accepted",
    decidedOn: "2026-11-22",
    madeById: rui,
    recordedById: rui,
    decision: "The app signs in with the same tokens as agents (MOB-7).",
    evidenceKind: "ircMessage",
    evidenceReference: "#mobile-client 2026-11-22 10:41",
    evidenceExcerpt: "Same tokens, same expiry.",
    answeredAt: "2026-11-22T11:00:00Z",
    answeredById: rui,
    links: [linkedIssues.mob7],
  }),
  decision({
    sequence: 110,
    identifier: "D-00010-MOB",
    projectKey: "MOB",
    title: "Ship a tablet layout in the first release",
    status: "rejected",
    decidedOn: "2026-11-19",
    ...agentMade(lynx, "crew"),
    recordedById: perseus,
    decision: "Build a two-pane layout for tablets now.",
    answerNotes: "After the first release.",
    answeredAt: "2026-11-19T15:00:00Z",
    answeredById: rui,
    revisions: [
      logged("2026-11-19T10:00:00Z", perseus),
      then(2, "2026-11-19T15:00:00Z", rui, ["status", "answerNotes"]),
    ],
  }),
  decision({
    sequence: 109,
    identifier: "D-00009-MOB",
    projectKey: "MOB",
    title: "Sign off the offline drafts note (MOB-DOC-1 revision 1)",
    status: "proposed",
    decidedOn: "2026-11-28",
    ...agentMade(lynx, "crew"),
    recordedById: perseus,
    decision: "MOB-DOC-1 revision 1 describes how drafts wait offline.",
    choices: {
      options: [
        { id: "approve-document", label: "Sign off revision 1" },
        { id: "request-changes", label: "Ask for changes" },
      ],
      recommendedOptionId: "approve-document",
      documentApproval: {
        issueId: linkedIssues.mob3.id,
        documentId: issueDocumentIds.mobDoc1,
        documentRevision: 1,
        documentReference: "MOB-DOC-1",
      },
    },
    requiredApproverId: rui,
    links: [linkedIssues.mob3],
    primaryIssueId: linkedIssues.mob3.id,
  }),
];

/** Every sample decision, newest first. */
export const decisions: readonly FixtureDecision[] = [
  ...current,
  ...legacyDecisions.map((spec) => decision(spec)),
].toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));

export type LegacySpec = Spec;
