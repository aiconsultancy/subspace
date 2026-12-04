/**
 * Sample decisions in PLAT, MOB and the archived LEG project: proposals with
 * and without options, design and document approvals, and every outcome.
 * The mock store (`handlers/decisions.ts`) copies them and works out what
 * the signed-in persona may see and do.
 */
import { legacyDecisions } from "./decisions-legacy.ts";
import { people } from "./people.ts";

import type {
  ChatAnswerSource,
  DecisionChoices,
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
  readonly selectedOptionId: string | null;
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

/** Fixture IDs: decisions 4xx, linked issues 5xx. */
function uuid(block: number, sequence: number) {
  return `00000000-0000-4000-8000-000000${String(block)}${String(sequence).padStart(3, "0")}`;
}

export function decisionId(sequence: number) {
  return uuid(4, sequence);
}

/** Issues that decisions link to, by key. */
export const linkedIssues = {
  plat12: {
    id: uuid(5, 12),
    identifier: "PLAT-12",
    title: "Issue short-lived API tokens to agents",
    ownerId: people.ada.id,
  },
  plat15: {
    id: uuid(5, 15),
    identifier: "PLAT-15",
    title: "Show token expiry in the account menu",
    ownerId: people.rui.id,
  },
  plat18: {
    id: uuid(5, 18),
    identifier: "PLAT-18",
    title: "Build the new sign-in page",
    ownerId: people.rui.id,
  },
  plat20: {
    id: uuid(5, 20),
    identifier: "PLAT-20",
    title: "Store audit events in their own table",
    ownerId: people.ada.id,
  },
  plat21: {
    id: uuid(5, 21),
    identifier: "PLAT-21",
    title: "Export audit events as CSV",
    ownerId: people.rui.id,
  },
  plat24: {
    id: uuid(5, 24),
    identifier: "PLAT-24",
    title: "Write the rate-limit guide",
    ownerId: people.ada.id,
  },
  mob4: {
    id: uuid(5, 104),
    identifier: "MOB-4",
    title: "Offline mode for the issue list",
    ownerId: people.rui.id,
  },
  mob7: {
    id: uuid(5, 107),
    identifier: "MOB-7",
    title: "Sign in with the platform's tokens",
    ownerId: people.rui.id,
  },
} as const satisfies Record<string, FixtureLink>;

const orion = people.orion.id;
const lyra = people.lyra.id;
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
    ...agentMade(orion, "captain"),
    decision:
      "Agents get API tokens that expire after **30 days**, as PLAT-12 proposes.\n\n## What changes\n\n- Tokens carry their expiry.\n- The account menu shows it (PLAT-15).",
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
    links: [linkedIssues.plat12, linkedIssues.plat15, linkedIssues.mob7],
    tags: ["auth", "tokens"],
  }),
  decision({
    sequence: 41,
    identifier: "D-00041-PLAT",
    projectKey: "PLAT",
    title: "Sign off the sign-in page design (PLAT-DOC-4 revision 3)",
    status: "proposed",
    decidedOn: "2026-12-01",
    ...agentMade(lyra, "crew"),
    recordedById: orion,
    decision:
      "PLAT-DOC-4 revision 3 is ready for sign-off. It shows the sign-in page with one button per provider.",
    choices: {
      options: [
        { id: "approve-design", label: "Sign off revision 3" },
        {
          id: "request-changes",
          label: "Ask for changes",
          description: "Say what to change; a new revision follows.",
        },
      ],
      recommendedOptionId: "approve-design",
      designApproval: {
        issueId: linkedIssues.plat18.id,
        documentId: uuid(6, 4),
        documentRevision: 3,
        documentReference: "PLAT-DOC-4",
      },
    },
    links: [linkedIssues.plat18],
    primaryIssueId: linkedIssues.plat18.id,
    tags: ["design"],
  }),
  decision({
    sequence: 40,
    identifier: "D-00040-PLAT",
    projectKey: "PLAT",
    title: "Keep audit events for 400 days",
    status: "proposed",
    decidedOn: "2026-11-30",
    ...agentMade(orion, "captain"),
    decision:
      "Audit events stay for **400 days**, then they are deleted.\n\nA year and a month covers yearly reviews that start late.",
    implications: "The audit table grows to about 40 million rows.",
    assigneeId: ada,
    links: [linkedIssues.plat12, linkedIssues.plat20, linkedIssues.plat21],
    revisions: [
      logged("2026-11-30T09:12:00Z", orion),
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
    ...agentMade(orion, "captain"),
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
    context: "PLAT-20 needs somewhere to keep the events.",
    alternatives: "- A log service\n- Files in object storage",
    implications: "Backups grow by about 2 GB a month.",
    evidenceKind: "teamsMessage",
    evidenceReference: "https://chat.example.com/platform/thread/1182",
    evidenceExcerpt: "Agreed: one table, same transaction.",
    answerNotes: "Agreed. Index by project and time.",
    answeredAt: "2026-11-26T15:02:00Z",
    answeredById: ada,
    supersedesId: decisionId(31),
    links: [linkedIssues.plat20],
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
    evidenceReference: "PLAT-21 comment",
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
    ...agentMade(orion, "captain"),
    decision: "Run a second copy of the API in another region.",
    withdrawalReason: "Out of scope until the launch is done.",
    answeredAt: "2026-11-21T08:15:00Z",
    answeredById: ada,
    revisions: [
      logged("2026-11-20T10:00:00Z", orion),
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
    ...agentMade(orion, "captain"),
    decision: "Every list endpoint pages with an opaque cursor.",
    choices: {
      options: [
        { id: "cursor", label: "Opaque cursors" },
        { id: "offset", label: "Offsets" },
      ],
      recommendedOptionId: "cursor",
    },
    selectedOptionId: "cursor",
    chatAnswerSource: {
      kind: "ircMessage",
      reference: "#platform-launch 2026-11-18 14:02",
    },
    answeredAt: "2026-11-18T14:02:00Z",
    answeredById: rui,
    revisions: [
      logged("2026-11-18T10:00:00Z", orion),
      then(2, "2026-11-18T14:02:00Z", rui, [
        "status",
        "selectedOptionId",
        "chatAnswerSource",
      ]),
    ],
  }),
  decision({
    sequence: 34,
    identifier: "D-00034-PLAT",
    projectKey: "PLAT",
    title: "Sign off the token guide (PLAT-DOC-2 revision 5)",
    status: "accepted",
    decidedOn: "2026-11-16",
    ...agentMade(lyra, "crew"),
    recordedById: orion,
    decision: "PLAT-DOC-2 revision 5 is ready for sign-off.",
    choices: {
      options: [
        { id: "approve-document", label: "Sign off revision 5" },
        { id: "request-changes", label: "Ask for changes" },
      ],
      recommendedOptionId: "approve-document",
      documentApproval: {
        issueId: linkedIssues.plat12.id,
        documentId: uuid(6, 2),
        documentRevision: 5,
        documentReference: "PLAT-DOC-2",
      },
    },
    selectedOptionId: "approve-document",
    answeredAt: "2026-11-17T09:00:00Z",
    answeredById: ada,
    links: [linkedIssues.plat12],
    primaryIssueId: linkedIssues.plat12.id,
    revisions: [
      logged("2026-11-16T10:00:00Z", orion),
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
    ...agentMade(orion, "captain"),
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
      logged("2026-11-12T10:00:00Z", orion),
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
    ...agentMade(lyra, "crew"),
    recordedById: orion,
    decision: "The app keeps the last issue list it read, for MOB-4.",
    links: [linkedIssues.mob4],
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
    ...agentMade(lyra, "crew"),
    recordedById: orion,
    decision: "Build a two-pane layout for tablets now.",
    answerNotes: "After the first release.",
    answeredAt: "2026-11-19T15:00:00Z",
    answeredById: rui,
    revisions: [
      logged("2026-11-19T10:00:00Z", orion),
      then(2, "2026-11-19T15:00:00Z", rui, ["status", "answerNotes"]),
    ],
  }),
  decision({
    sequence: 109,
    identifier: "D-00009-MOB",
    projectKey: "MOB",
    title: "Sign off the offline mode spec (MOB-DOC-1 revision 2)",
    status: "proposed",
    decidedOn: "2026-11-28",
    ...agentMade(lyra, "crew"),
    recordedById: orion,
    decision: "MOB-DOC-1 revision 2 describes offline reading.",
    choices: {
      options: [
        { id: "approve-document", label: "Sign off revision 2" },
        { id: "request-changes", label: "Ask for changes" },
      ],
      recommendedOptionId: "approve-document",
      documentApproval: {
        issueId: linkedIssues.mob4.id,
        documentId: uuid(6, 101),
        documentRevision: 2,
        documentReference: "MOB-DOC-1",
      },
    },
    requiredApproverId: rui,
    links: [linkedIssues.mob4],
    primaryIssueId: linkedIssues.mob4.id,
  }),
];

/** Every sample decision, newest first. */
export const decisions: readonly FixtureDecision[] = [
  ...current,
  ...legacyDecisions.map((spec) => decision(spec)),
].toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));

export type LegacySpec = Spec;
