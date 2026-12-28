/** The Customer portal's documents: four on its issues, and the project's own, with the pages below them. */
import { customTypeIds } from "@/mocks/fixtures/document-types.ts";
import { numbered, savedOnce } from "@/mocks/fixtures/document-seeds.ts";
import { issueIdOf } from "@/mocks/fixtures/issues.ts";
import { people, personOf } from "@/mocks/fixtures/people.ts";

import { changePlanDesign } from "./change-plan-design.ts";
import { webDocumentIds, webId } from "./ids.ts";
import { planChangesSpec } from "./plan-changes-spec.ts";
import {
  invoicesReleasePlan,
  selfServiceReleasePlan,
} from "./release-plans.ts";
import { supportPages } from "./support-guide.ts";

import type {
  FixtureIssueDocument,
  FixtureProjectDocument,
} from "@/mocks/fixtures/document-seeds.ts";
import type { FixturePerson } from "@/mocks/fixtures/people.ts";

/** A model review that a revision needed, and got. */
function reviewed(model: string, reasoning: "high" | "medium", id: number) {
  return {
    model,
    reasoning,
    status: "met",
    reviewId: webId("approval", 100 + id),
  } as const;
}

const releasePlan = {
  type: "general",
  subtype: "Release plan",
  documentTypeId: customTypeIds.releasePlan,
  archivedAt: null,
  reviews: {},
} as const;

export const webIssueDocuments: readonly FixtureIssueDocument[] = [
  {
    id: webDocumentIds.changePlanDesign,
    reference: "WEB-DOC-1",
    issueId: issueIdOf("WEB-3"),
    type: "design",
    subtype: null,
    archivedAt: null,
    revisions: numbered(changePlanDesign),
    reviews: {
      2: [reviewed("Example reviewer", "high", 1)],
      3: [reviewed("Example reviewer", "high", 2)],
    },
  },
  {
    id: webDocumentIds.planChangesSpec,
    reference: "WEB-DOC-2",
    issueId: issueIdOf("WEB-3"),
    type: "spec",
    subtype: null,
    archivedAt: null,
    revisions: numbered(planChangesSpec),
    reviews: { 2: [reviewed("Example planner", "medium", 3)] },
  },
  {
    ...releasePlan,
    id: webDocumentIds.releasePlan,
    reference: "WEB-DOC-3",
    issueId: issueIdOf("WEB-1"),
    revisions: numbered(selfServiceReleasePlan),
  },
  {
    ...releasePlan,
    id: webDocumentIds.invoicesReleasePlan,
    reference: "WEB-DOC-4",
    issueId: issueIdOf("WEB-1"),
    revisions: numbered(invoicesReleasePlan),
  },
];

const brief = [
  "# Why we are building this",
  "",
  "Support answers about 300 messages a week. 4 in 10 are about billing or usage, and most of those ask for something that we already know: an invoice, a receipt, a limit.",
  "",
  "The portal shows customers what we know, and lets them change what is theirs to change.",
  "",
  "# Who it is for",
  "",
  "- **The person who pays.** Wants invoices and receipts at the end of the month, then nothing.",
  "- **The person who runs the team.** Wants to know when a limit is near, and to fix it that day.",
  "",
  "# What good looks like",
  "",
  "| Measure | October | Goal for January |",
  "| --- | ---: | ---: |",
  "| Billing messages a day | 24 | under 8 |",
  "| Plan changes made by support | 61 a month | under 10 |",
  "| Customers who look at usage each month | 12% | 40% |",
  "",
  "# What it is not",
  "",
  "- A way to agree special prices. A person does that.",
  "- A second place to manage boards.",
  "",
  "# Where the work is",
  "",
  "WEB-1 is billing, WEB-10 is usage, and WEB-17 opens the portal to everyone.",
].join("\n");

/** Revision 1 of the brief. */
const firstBrief = [
  "# Why we are building this",
  "",
  "Support answers about 300 messages a week, and too many of them are about billing.",
  "",
  "# What good looks like",
  "",
  "Customers find their own invoices, and support has time for harder questions.",
].join("\n");

const billing = [
  "# How billing fits together",
  "",
  "The portal never talks to the card company. It asks the billing service, which keeps the only copy of plans, invoices and payments.",
  "",
  "```mermaid",
  "flowchart LR",
  "  Portal[Customer portal] --> Billing[Billing service]",
  "  Billing --> Store[(Invoices and plans)]",
  "  Billing --> Cards[Card payments]",
  "  Billing --> Mail[Receipts by email]",
  "```",
  "",
  "# Who owns what",
  "",
  "| Part | Keeps | Changed by |",
  "| --- | --- | --- |",
  "| Billing service | Plans, invoices, payments | WEB-7, WEB-9 |",
  "| Card payments | Cards. We store only the last four digits | WEB-22 |",
  "| Receipts | Who gets one, and which addresses refuse it | WEB-4 |",
  "",
  "# Rules that do not change",
  "",
  "1. An invoice is never edited. A mistake gets a credit note.",
  "2. A payment and the change it pays for succeed or fail together.",
  "3. Every amount is a whole number of pence.",
].join("\n");

const runbook = [
  "# When a customer asks about a charge",
  "",
  "1. Open their Billing page and find the invoice they mean.",
  "2. For a part-month charge, read the sum to them: the difference between the plans, for the days left (WEB-7).",
  "3. If the amount is wrong, do not refund it yourself. File an issue in WEB and write its number in the reply.",
  "",
  "# When receipts do not arrive",
  "",
  "Billing marks an address that refused the email. Ask the customer to fix or remove it, then choose **Send again**.",
  "",
  "# When a release has to stop",
  "",
  "Rui can stop it. If Rui is away, Ada can. Write in the Harbour channel first, then tell Noor, who tells customers.",
].join("\n");

/** A document that one person wrote and saved once. */
function savedBy(person: FixturePerson, at: string) {
  const author = personOf(person);

  return {
    ...savedOnce,
    projectKey: "WEB",
    createdAt: at,
    createdBy: author,
    lastSavedAt: at,
    lastSavedBy: author,
  };
}

export const webProjectDocuments: readonly FixtureProjectDocument[] = [
  {
    ...savedBy(people.joe, "2026-10-12T09:00:00Z"),
    id: webDocumentIds.brief,
    linkedProjectKeys: ["MOB"],
    title: "Customer portal brief",
    version: 2,
    revisionNumber: 2,
    lastSavedAt: "2026-11-02T10:00:00Z",
    // Ada has commented on it.
    subscription: { subscribed: true, explicitChoice: false },
    content: brief,
    earlier: [
      {
        revisionNumber: 1,
        lastSavedAt: "2026-10-12T09:00:00Z",
        lastSavedBy: personOf(people.joe),
        title: "Customer portal brief",
        content: firstBrief,
      },
    ],
  },
  {
    ...savedBy(people.rui, "2026-10-29T14:20:00Z"),
    id: webDocumentIds.billing,
    title: "How billing fits together",
    documentType: {
      id: customTypeIds.architecture,
      name: "Architecture",
      isActive: true,
    },
    content: billing,
  },
  {
    ...savedBy(people.joe, "2026-11-27T11:45:00Z"),
    id: webDocumentIds.supportGuide,
    title: "Billing questions: a guide for support",
    documentType: {
      id: customTypeIds.runbook,
      name: "Runbook",
      isActive: true,
    },
    content: runbook,
  },
  ...supportPages,
];
