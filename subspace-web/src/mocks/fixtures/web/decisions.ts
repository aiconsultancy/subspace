/**
 * The Customer portal's decisions. Together they show each way an approval
 * runs: any one of two designers' choices still open, everyone needed with
 * one person left, a single named approver, changes requested with notes,
 * and a completed "all", beside questions with options and plain proposals.
 */
import {
  agentMade,
  decision,
  decisionId,
  link,
  logged,
  revised,
} from "@/mocks/fixtures/decision-seeds.ts";
import { people } from "@/mocks/fixtures/people.ts";
import { ruleVersions } from "@/mocks/fixtures/projects.ts";

import { webDocumentIds, webId } from "./ids.ts";

import type { ApprovalProgress } from "@/integrations/decisions/types.ts";
import type { FixtureDecision } from "@/mocks/fixtures/decision-seeds.ts";

const ada = people.ada.id;
const rui = people.rui.id;
const jane = people.jane.id;
const joe = people.joe.id;
const perseus = people.perseus.id;
const lynx = people.lynx.id;

const web1 = link("WEB-1");
const web2 = link("WEB-2");
const web3 = link("WEB-3");
const web9 = link("WEB-9");
const web11 = link("WEB-11");
const web16 = link("WEB-16");
const web17 = link("WEB-17");
const web22 = link("WEB-22");

const captain = agentMade(perseus, "captain");
const crew = agentMade(lynx, "crew");

/** The two answers of every approval, as the API names them. */
function signOff(kind: "design" | "document", revision: number) {
  const approve = `approve-${kind}` as const;

  return {
    options: [
      { id: approve, label: `Sign off revision ${String(revision)}` },
      {
        id: "request-changes",
        label: "Ask for changes",
        description: "Say what to change; a new revision follows.",
      },
    ],
    recommendedOptionId: approve,
  };
}

/** Any one of the two people who answer for the design. */
const designRule = {
  mode: "any",
  approvers: [jane, joe],
  ruleVersion: ruleVersions.webDesign,
  approvedBy: [],
} satisfies ApprovalProgress;

/** Everyone who answers for a release. */
const releaseRule = {
  mode: "all",
  approvers: [ada, rui, jane],
  ruleVersion: ruleVersions.webRelease,
} satisfies Partial<ApprovalProgress>;

const waiting: readonly FixtureDecision[] = [
  decision({
    sequence: 325,
    identifier: "D-00025-WEB",
    projectKey: "WEB",
    title: "Ask why when a customer moves to a smaller plan",
    status: "proposed",
    decidedOn: "2026-12-03",
    createdAt: "2026-12-03T16:12:00Z",
    ...crew,
    recordedById: perseus,
    decision:
      "Show one optional question after a customer confirms a smaller plan: **What made you change?** Four answers and a text box. Nothing blocks the change.",
    why: "Support learns the reason today because customers have to write in. Once they change plan alone, we stop hearing it.",
    implications:
      "The answers go to the weekly support summary. They are deleted after 12 months.",
    links: [web3],
    primaryIssueId: web3.id,
    assigneeId: joe,
    tags: ["billing"],
  }),
  decision({
    sequence: 324,
    identifier: "D-00024-WEB",
    projectKey: "WEB",
    title: "What happens when a team is too big for the plan it picks?",
    status: "proposed",
    decidedOn: "2026-12-03",
    createdAt: "2026-12-03T15:20:00Z",
    ...captain,
    decision:
      "Larkfield Studio has 10 members. Starter allows 3. Choose what the page does when they pick Starter.",
    why: "14 of the 61 plan changes in October were to a plan that was too small for the team.",
    context:
      "WEB-3 is ready apart from this screen. WEB-DOC-2 leaves the answer open.",
    choices: {
      options: [
        {
          id: "ask-first",
          label: "Ask them to remove people first",
          description:
            "Say how many are too many and link to the Team page. Nobody loses access by surprise.",
        },
        {
          id: "read-only",
          label: "Let them change, and make the newest members read-only",
          description:
            "Quicker, but people find out when they next try to edit.",
        },
        {
          id: "grace",
          label: "Let them change, with 14 days to remove people",
          description:
            "Friendlier. It needs reminders, and another week of work.",
        },
      ],
      recommendedOptionId: "ask-first",
    },
    links: [web3],
    primaryIssueId: web3.id,
    assigneeId: joe,
    tags: ["billing", "plans"],
  }),
  decision({
    sequence: 323,
    identifier: "D-00023-WEB",
    projectKey: "WEB",
    title: "Sign off the release plan for self-service billing (WEB-DOC-3)",
    status: "proposed",
    decidedOn: "2026-12-03",
    createdAt: "2026-12-03T09:02:00Z",
    ...captain,
    decision:
      "WEB-DOC-3 revision 1 takes the new Billing pages from 200 customers to all 3,400 in three steps, from 14 to 18 December.\n\n## What you are agreeing to\n\n- **14 December:** customers who were invited can change plan.\n- **15 December:** the first 1,000 customers move over (WEB-19).\n- **18 December:** everyone else.\n\nWe stop if more than 1 payment in 100 fails, or if support gets more than 40 billing messages in a day.",
    why: "Money moves without a person checking it, so engineering, the tech lead and design all sign this one.",
    context:
      "Joe wrote the plan on 16 November. I checked its dates and limits against this week's numbers, and they still hold.",
    implications:
      "The old Billing page stays for a week after the last step (WEB-23). Support has one more person on duty on 14, 15 and 18 December.",
    choices: {
      ...signOff("document", 1),
      documentApproval: {
        issueId: web1.id,
        documentId: webDocumentIds.releasePlan,
        documentRevision: 1,
        documentReference: "WEB-DOC-3",
      },
    },
    approvalProgress: { ...releaseRule, approvedBy: [rui, jane] },
    links: [web1, web3, web17],
    primaryIssueId: web1.id,
    tags: ["release"],
    revisions: [
      logged("2026-12-03T09:02:00Z", perseus),
      revised(2, "2026-12-03T11:30:00Z", rui, ["approvalProgress"]),
      revised(3, "2026-12-03T14:12:00Z", jane, ["approvalProgress"]),
    ],
  }),
  decision({
    sequence: 321,
    identifier: "D-00021-WEB",
    projectKey: "WEB",
    title: "Sign off the Change plan design (WEB-DOC-1 revision 3)",
    status: "proposed",
    decidedOn: "2026-12-02",
    createdAt: "2026-12-02T09:31:00Z",
    ...crew,
    recordedById: perseus,
    decision:
      "Revision 3 of WEB-DOC-1 answers both notes on revision 2.\n\n- What the customer pays today, and from which date, sits beside the plans and above the button.\n- On a phone, the plan they have now stays at the top.\n\nThe screenshots show both widths.",
    why: "WEB-3 is built to this revision, so a change after today moves its date.",
    choices: {
      ...signOff("design", 3),
      designApproval: {
        issueId: web3.id,
        documentId: webDocumentIds.changePlanDesign,
        documentRevision: 3,
        documentReference: "WEB-DOC-1",
      },
    },
    approvalProgress: designRule,
    links: [web3],
    primaryIssueId: web3.id,
    tags: ["design"],
  }),
];

const answered: readonly FixtureDecision[] = [
  decision({
    sequence: 322,
    identifier: "D-00022-WEB",
    projectKey: "WEB",
    title: "Sign off the Plan changes spec (WEB-DOC-2 revision 2)",
    status: "accepted",
    decidedOn: "2026-12-02",
    createdAt: "2026-12-02T11:01:00Z",
    ...captain,
    decision:
      "Revision 2 of WEB-DOC-2 follows D-00019-WEB: a bigger plan starts at once and is charged for the days left; a smaller plan starts at the next renewal.\n\nIt also says what happens when the card is refused.",
    why: "WEB-7 is built to this spec.",
    choices: {
      ...signOff("document", 2),
      documentApproval: {
        issueId: web3.id,
        documentId: webDocumentIds.planChangesSpec,
        documentRevision: 2,
        documentReference: "WEB-DOC-2",
      },
    },
    requiredApproverId: rui,
    selectedOptionId: "approve-document",
    answeredAt: "2026-12-02T15:40:00Z",
    answeredById: rui,
    links: [web3],
    primaryIssueId: web3.id,
    tags: ["spec"],
    revisions: [
      logged("2026-12-02T11:01:00Z", perseus),
      revised(2, "2026-12-02T15:40:00Z", rui, [
        "status",
        "selectedOptionId",
        "madeBy",
      ]),
    ],
  }),
  decision({
    sequence: 320,
    identifier: "D-00020-WEB",
    projectKey: "WEB",
    title: "Sign off the Change plan design (WEB-DOC-1 revision 2)",
    status: "rejected",
    decidedOn: "2026-11-30",
    createdAt: "2026-11-30T10:01:00Z",
    ...crew,
    recordedById: perseus,
    decision:
      "Revision 2 of WEB-DOC-1 has the first full screens: three plans side by side, and one confirmation below them.",
    choices: {
      ...signOff("design", 2),
      designApproval: {
        issueId: web3.id,
        documentId: webDocumentIds.changePlanDesign,
        documentRevision: 2,
        documentReference: "WEB-DOC-1",
        revisionNotes:
          "Close, but two things have to change before customers see it.\n\n1. The page says “your new price will be on your next invoice” and never says how much. Show what they pay today and from which date, before the button.\n2. On a phone the current plan scrolls out of sight, so there is nothing to compare with. Keep it at the top.",
      },
    },
    selectedOptionId: "request-changes",
    answeredAt: "2026-12-01T16:10:00Z",
    answeredById: jane,
    approvalProgress: designRule,
    links: [web3],
    primaryIssueId: web3.id,
    tags: ["design"],
    revisions: [
      logged("2026-11-30T10:01:00Z", perseus),
      revised(2, "2026-12-01T16:10:00Z", jane, [
        "status",
        "selectedOptionId",
        "revisionNotes",
        "madeBy",
      ]),
    ],
  }),
  decision({
    sequence: 319,
    identifier: "D-00019-WEB",
    projectKey: "WEB",
    title: "When should a plan change take effect?",
    status: "accepted",
    decidedOn: "2026-11-26",
    createdAt: "2026-11-26T14:18:00Z",
    ...captain,
    decision:
      "A customer can change plan on any day of the month. Choose when the new plan, its limits and its price begin.",
    why: "Of the 61 plan changes that support made in October, 43 went up, and 38 of those customers asked for it the same day. The 18 who went down had all paid for the month already.\n\nStarting bigger plans at once gives people what they came for. Starting smaller ones at renewal means that nobody loses what they paid for, and we make no refunds.",
    context:
      "WEB-3 needs this before the sums can be written down in WEB-DOC-2.",
    implications:
      "WEB-7 charges the difference for the days left when a plan goes up. A smaller plan is booked, and the customer can cancel it until the renewal date.",
    choices: {
      options: [
        {
          id: "up-now-down-later",
          label: "Bigger plans now, smaller plans at renewal",
          description:
            "Customers get more room at once and pay for the days left. Nobody loses what they paid for.",
        },
        {
          id: "at-renewal",
          label: "Every change at renewal",
          description:
            "The simplest sums. A team that has reached its limit waits up to a month.",
        },
        {
          id: "now",
          label: "Every change at once",
          description:
            "The same rule both ways, but each smaller plan needs a part refund. Support made 18 in October.",
        },
      ],
      recommendedOptionId: "up-now-down-later",
    },
    selectedOptionId: "up-now-down-later",
    chatAnswerSource: {
      kind: "slackMessage",
      reference: "https://chat.example.com/archives/C042/p1795711320",
    },
    answeredAt: "2026-11-26T16:42:00Z",
    answeredById: joe,
    assigneeId: joe,
    links: [web3, link("WEB-7")],
    primaryIssueId: web3.id,
    tags: ["billing", "plans"],
    revisions: [
      logged("2026-11-26T14:18:00Z", perseus),
      revised(2, "2026-11-26T16:42:00Z", joe, [
        "status",
        "selectedOptionId",
        "chatAnswerSource",
        "madeBy",
      ]),
    ],
  }),
  decision({
    sequence: 318,
    identifier: "D-00018-WEB",
    projectKey: "WEB",
    title: "Sign off the release plan for invoices (WEB-DOC-4)",
    status: "accepted",
    decidedOn: "2026-11-18",
    createdAt: "2026-11-18T09:30:00Z",
    ...captain,
    decision:
      "WEB-DOC-4 revision 1 shows invoices to 20 test customers on 18 November, and to 200 invited customers on 20 November.",
    why: "It is the first time that customers see billing data in the portal.",
    choices: {
      ...signOff("document", 1),
      documentApproval: {
        issueId: web1.id,
        documentId: webDocumentIds.invoicesReleasePlan,
        documentRevision: 1,
        documentReference: "WEB-DOC-4",
      },
    },
    approvalProgress: { ...releaseRule, approvedBy: [jane, rui, ada] },
    selectedOptionId: "approve-document",
    answeredAt: "2026-11-18T13:25:00Z",
    answeredById: ada,
    links: [web1, web2],
    primaryIssueId: web1.id,
    tags: ["release"],
    revisions: [
      logged("2026-11-18T09:30:00Z", perseus),
      revised(2, "2026-11-18T10:05:00Z", jane, ["approvalProgress"]),
      revised(3, "2026-11-18T11:48:00Z", rui, ["approvalProgress"]),
      revised(4, "2026-11-18T13:25:00Z", ada, [
        "status",
        "selectedOptionId",
        "approvalProgress",
        "madeBy",
      ]),
    ],
  }),
  decision({
    sequence: 317,
    identifier: "D-00017-WEB",
    projectKey: "WEB",
    title: "When should we warn customers about their daily limit?",
    status: "accepted",
    decidedOn: "2026-11-16",
    createdAt: "2026-11-16T10:20:00Z",
    ...captain,
    decision: "Choose how full a day has to be before WEB-11 sends its email.",
    why: "At the usual pace, 80% leaves about three hours to act; 90% leaves one. An account that reaches 80% goes on to reach its limit two times in three.",
    choices: {
      options: [
        {
          id: "eighty",
          label: "At 80%",
          description: "One email a day at most, with time to act.",
        },
        {
          id: "ninety",
          label: "At 90%",
          description: "Fewer emails, and often too late.",
        },
      ],
      recommendedOptionId: "eighty",
    },
    selectedOptionId: "eighty",
    chatAnswerSource: {
      kind: "ircMessage",
      reference: "#harbour 2026-11-16 11:07",
    },
    answeredAt: "2026-11-16T11:07:00Z",
    answeredById: joe,
    assigneeId: joe,
    links: [web11],
    primaryIssueId: web11.id,
    tags: ["usage"],
    revisions: [
      logged("2026-11-16T10:20:00Z", perseus),
      revised(2, "2026-11-16T11:07:00Z", joe, [
        "status",
        "selectedOptionId",
        "chatAnswerSource",
        "madeBy",
      ]),
    ],
  }),
  decision({
    sequence: 316,
    identifier: "D-00016-WEB",
    projectKey: "WEB",
    title: "Show every invoice, not only the last twelve",
    status: "accepted",
    decidedOn: "2026-11-05",
    madeById: joe,
    recordedById: joe,
    decision:
      "The Billing page lists every invoice since the account was opened, 25 at a time.",
    why: "Finance teams ask for invoices from up to seven years ago. Twelve months would still send them to support.",
    alternatives:
      "- The last twelve invoices (D-00014-WEB)\n- Everything in one zip file by email",
    implications:
      "Invoices from before March 2022 have no PDF, so WEB-9 makes one from the stored lines.",
    evidenceKind: "meeting",
    evidenceReference: "Customer portal weekly, 5 November",
    evidenceExcerpt: "Everyone agreed: all of them, with pages.",
    answerNotes: "Yes. Show 25 at a time; 100 was slow on a phone.",
    answerChanges: [
      {
        id: webId("approval", 201),
        from: {
          status: "accepted",
          selectedOptionId: null,
          optionLabel: null,
          answerNotes: "Yes.",
        },
        to: {
          status: "accepted",
          selectedOptionId: null,
          optionLabel: null,
          answerNotes: "Yes. Show 25 at a time; 100 was slow on a phone.",
        },
        reason: "Settled the page size after trying it on three phones.",
        changedBy: {
          userId: joe,
          displayName: people.joe.displayName,
          available: true,
          kind: "human",
        },
        changedAt: "2026-11-06T09:20:00Z",
      },
    ],
    answeredAt: "2026-11-06T09:20:00Z",
    answeredById: joe,
    supersedesId: decisionId(314),
    links: [web2, web9],
    tags: ["invoices"],
    revisions: [
      logged("2026-11-05T10:00:00Z", joe),
      revised(2, "2026-11-05T15:10:00Z", rui, ["status", "answerNotes"]),
      revised(3, "2026-11-06T09:20:00Z", joe, ["answerChange", "answerNotes"]),
    ],
  }),
  decision({
    sequence: 315,
    identifier: "D-00015-WEB",
    projectKey: "WEB",
    title: "Open each invoice in a pop-up window",
    status: "rejected",
    decidedOn: "2026-11-04",
    ...crew,
    recordedById: perseus,
    decision: "Show an invoice in a window over the list, as WEB-16 proposes.",
    answerNotes:
      "Finance teams save invoices, they do not read them on screen. A PDF does the job and works on a phone.",
    answeredAt: "2026-11-05T11:00:00Z",
    answeredById: joe,
    assigneeId: joe,
    links: [web16],
    primaryIssueId: web16.id,
    tags: ["invoices"],
    revisions: [
      logged("2026-11-04T10:00:00Z", perseus),
      revised(2, "2026-11-05T11:00:00Z", joe, ["status", "answerNotes"]),
    ],
  }),
  decision({
    sequence: 314,
    identifier: "D-00014-WEB",
    projectKey: "WEB",
    title: "Show the last twelve invoices",
    status: "superseded",
    decidedOn: "2026-10-22",
    madeById: ada,
    recordedById: ada,
    decision: "The Billing page lists the last twelve invoices.",
    evidenceReference: "Customer portal weekly, 22 October",
    answeredAt: "2026-10-22T10:00:00Z",
    answeredById: ada,
    supersededById: decisionId(316),
    links: [web2],
    tags: ["invoices"],
    revisions: [
      logged("2026-10-22T10:00:00Z", ada),
      revised(2, "2026-11-05T15:10:00Z", rui, ["status", "supersededById"]),
    ],
  }),
  decision({
    sequence: 313,
    identifier: "D-00013-WEB",
    projectKey: "WEB",
    title: "Take bank transfers as well as cards",
    status: "withdrawn",
    decidedOn: "2026-10-27",
    ...captain,
    decision:
      "Let customers pay by bank transfer, and match each payment to its invoice.",
    withdrawalReason:
      "Three customers asked. We will look again when it is thirty.",
    answeredAt: "2026-10-28T09:40:00Z",
    answeredById: ada,
    links: [web22],
    primaryIssueId: web22.id,
    assigneeId: joe,
    tags: ["billing"],
    revisions: [
      logged("2026-10-27T10:00:00Z", perseus),
      revised(2, "2026-10-28T09:40:00Z", ada, ["status", "withdrawalReason"]),
    ],
  }),
];

export const webDecisions: readonly FixtureDecision[] = [
  ...waiting,
  ...answered,
];
