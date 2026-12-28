/**
 * The pages below the Customer portal's guide for support, nested up to the
 * five levels that a document tree may have. Pages with the same parent are
 * in their set order.
 */
import { savedOnce } from "@/mocks/fixtures/document-seeds.ts";
import { customTypeIds } from "@/mocks/fixtures/document-types.ts";
import { people, personOf } from "@/mocks/fixtures/people.ts";

import { supportPageIds, webDocumentIds } from "./ids.ts";

import type { FixtureProjectDocument } from "@/mocks/fixtures/document-seeds.ts";
import type { FixturePerson } from "@/mocks/fixtures/people.ts";

interface PageSeed {
  readonly id: string;
  readonly parentId: string;
  readonly title: string;
  readonly type?: { readonly id: string; readonly name: string };
  readonly author: FixturePerson;
  readonly savedAt: string;
  readonly content: readonly string[];
  /** Revision 1, for a page that was saved twice. */
  readonly first?: {
    readonly savedAt: string;
    readonly content: readonly string[];
  };
}

const runbook = { id: customTypeIds.runbook, name: "Runbook" };
const architecture = { id: customTypeIds.architecture, name: "Architecture" };

const seeds: readonly PageSeed[] = [
  {
    id: supportPageIds.partMonth,
    parentId: webDocumentIds.supportGuide,
    title: "Part-month charges",
    type: runbook,
    author: people.joe,
    savedAt: "2026-12-02T15:10:00Z",
    content: [
      "# What a part-month charge is",
      "",
      "A customer who moves to a bigger plan gets it at once, and pays the difference for the days left in the month. A smaller plan starts at the next renewal, and nothing is charged before then (D-00019-WEB).",
      "",
      "# What to say",
      "",
      "1. Find the invoice and read the line for the change.",
      "2. Say which days it covers.",
      "3. Send them the sum if they ask how we got there. The page below has it.",
    ],
    first: {
      savedAt: "2026-11-30T10:20:00Z",
      content: [
        "# What a part-month charge is",
        "",
        "A customer who moves to a bigger plan pays the difference for the days left in the month.",
        "",
        "What happens with a smaller plan is not written down yet.",
      ],
    },
  },
  {
    id: supportPageIds.sum,
    parentId: supportPageIds.partMonth,
    title: "How the sum is worked out",
    type: architecture,
    author: people.rui,
    savedAt: "2026-12-02T13:30:00Z",
    content: [
      "The difference between the two monthly prices, times the days left, divided by the days in the period, rounded to the nearest penny.",
      "",
      "| From | To | Days left | The sum | Charged |",
      "| --- | --- | --- | --- | ---: |",
      "| Team (£79) | Business (£189) | 11 of 30 | £110 × 11 ÷ 30 | £40.33 |",
      "",
      "WEB-DOC-2 has the rules, and WEB-7 builds them.",
    ],
  },
  {
    id: supportPageIds.twoChanges,
    parentId: supportPageIds.sum,
    title:
      "What the invoice says when a customer changes plan twice in the same month",
    author: people.joe,
    savedAt: "2026-12-02T16:40:00Z",
    content: [
      "Each move to a bigger plan has a line of its own, with its date and the days it covers.",
      "",
      "A move to a smaller plan has no line. It says when the smaller plan starts.",
      "",
      "Never add the lines together for a customer. Read them one at a time, oldest first.",
    ],
  },
  {
    id: supportPageIds.portuguese,
    parentId: supportPageIds.twoChanges,
    title: "The same words in Portuguese",
    author: people.rui,
    savedAt: "2026-12-03T09:25:00Z",
    content: [
      "For customers who write to us in Portuguese (WEB-15). The invoice itself is still in English.",
      "",
      "| English | Portuguese |",
      "| --- | --- |",
      "| The difference for the days left | A diferença pelos dias que faltam |",
      "| Your new plan starts today | O seu novo plano começa hoje |",
      "| Nothing is charged today | Hoje não é cobrado nada |",
    ],
  },
  {
    id: supportPageIds.refunds,
    parentId: webDocumentIds.supportGuide,
    title: "Refunds and credit notes",
    author: people.joe,
    savedAt: "2026-12-01T11:05:00Z",
    content: [
      "# Which one to use",
      "",
      "- **A credit note** when the invoice is wrong. The invoice itself never changes.",
      "- **A refund** when the invoice is right and we decide to give the money back.",
      "",
      "Billing makes both. File an issue in WEB and write its number in the reply.",
    ],
    first: {
      savedAt: "2026-11-30T10:45:00Z",
      content: [
        "# Which one to use",
        "",
        "A credit note when the invoice is wrong, and a refund when it is right.",
        "",
        "Billing makes both.",
      ],
    },
  },
  {
    id: supportPageIds.creditNotes,
    parentId: supportPageIds.refunds,
    title: "When to give a credit note",
    author: people.joe,
    savedAt: "2026-12-01T11:20:00Z",
    content: [
      "- The amount, the plan or the dates on the invoice are wrong.",
      "- The customer paid the same invoice twice.",
      "- The purchase order number is missing, and their finance team refuses the invoice (WEB-8).",
      "",
      "A customer who only changed their mind gets a refund, not a credit note.",
    ],
  },
  {
    id: supportPageIds.approval,
    parentId: supportPageIds.refunds,
    title: "Who can approve a refund",
    author: people.joe,
    savedAt: "2026-12-01T11:40:00Z",
    content: [
      "| Amount | Who |",
      "| --- | --- |",
      "| Up to £50 | Anyone in support |",
      "| Up to £500 | Joe |",
      "| More | Ada |",
      "",
      "If Joe is away, ask Ada.",
    ],
  },
  {
    id: supportPageIds.receipts,
    parentId: webDocumentIds.supportGuide,
    title: "Receipts that do not arrive",
    type: runbook,
    author: people.joe,
    savedAt: "2026-12-03T10:15:00Z",
    content: [
      "1. Open the customer's Billing page. An address that refused the email has a mark beside it.",
      "2. Ask the customer to fix the address or remove it.",
      "3. Choose **Send again**. A receipt goes once to each address, so nobody gets two (WEB-4).",
      "",
      "If no address has a mark, ask them to look in their spam folder first.",
    ],
  },
];

export const supportPages: readonly FixtureProjectDocument[] = seeds.map(
  ({ id, parentId, title, type, author, savedAt, content, first }) => {
    const person = personOf(author);
    const revision = first ? 2 : 1;

    return {
      ...savedOnce,
      projectKey: "WEB",
      id,
      parentId,
      title,
      documentType: type ? { ...type, isActive: true } : null,
      version: revision,
      revisionNumber: revision,
      createdAt: first?.savedAt ?? savedAt,
      createdBy: person,
      lastSavedAt: savedAt,
      lastSavedBy: person,
      content: content.join("\n"),
      earlier: first
        ? [
            {
              revisionNumber: 1,
              lastSavedAt: first.savedAt,
              lastSavedBy: person,
              title,
              content: first.content.join("\n"),
            },
          ]
        : [],
    };
  },
);
