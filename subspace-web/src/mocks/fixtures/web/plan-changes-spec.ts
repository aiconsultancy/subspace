/** WEB-DOC-2, the Plan changes spec: an outline, then the version Rui signed. */
import { people } from "@/mocks/fixtures/people.ts";

import type { RevisionSeed } from "@/mocks/fixtures/document-seeds.ts";

const title = "Plan changes";

const summary = [
  "# Summary",
  "",
  "One request moves a customer from one plan to another and charges what is owed. The Change plan page (WEB-3) calls it, and WEB-7 builds it.",
];

const first = [
  ...summary,
  "",
  "# The request",
  "",
  "`POST /v1/plan-changes` with the plan's name. It answers with the new plan.",
  "",
  "# When it takes effect",
  "",
  "To be decided: at once, or at the next renewal.",
  "",
  "# Errors",
  "",
  "- `409` when the customer already has the plan.",
  "- `402` when the card is refused.",
];

const second = [
  ...summary,
  "",
  "# The request",
  "",
  "```http",
  "POST /v1/plan-changes",
  "Idempotency-Key: 4f0c-larkfield-business",
  "",
  '{ "plan": "business", "expectedCharge": 4033 }',
  "```",
  "",
  "`expectedCharge` is the amount in pence that the page showed. If the sum has changed since, nothing is charged and the page shows the new one.",
  "",
  "`GET /v1/plan-changes/preview?plan=business` gives that amount before anyone confirms.",
  "",
  "# When it takes effect",
  "",
  "D-00019-WEB settles it.",
  "",
  "| Change | Starts | Charged today |",
  "| --- | --- | --- |",
  "| To a bigger plan | At once | The difference for the days left |",
  "| To a smaller plan | At the next renewal | Nothing |",
  "",
  "# The sum",
  "",
  "The difference between the two monthly prices, times the days left, divided by the days in the period, rounded to the nearest penny.",
  "",
  "Larkfield Studio moves from Team (£79) to Business (£189) on 3 December, with 11 of 30 days left: £110 × 11 ÷ 30 = **£40.33**.",
  "",
  "# Errors",
  "",
  "| Status | When | What the customer keeps |",
  "| --- | --- | --- |",
  "| `402` | The card is refused | Their plan, limits and next invoice |",
  "| `409` | They already have the plan, or another change is running | Everything as it was |",
  "| `422` | The team is too big for the plan | Everything as it was; Joe decides what the page offers |",
  "",
  "# One change at a time",
  "",
  "The charge and the plan change succeed or fail together. Sending the same `Idempotency-Key` twice charges once.",
  "",
  "# Tests",
  "",
  "1. The sums for the first, middle and last day of a 28, 30 and 31 day period.",
  "2. A refused card, and a second change sent while the first is running.",
  "3. 40 past changes that support made by hand.",
];

export const planChangesSpec: readonly RevisionSeed[] = [
  {
    title,
    author: people.rui,
    createdAt: "2026-11-12T10:00:00Z",
    note: "Outline, to start the talk about dates.",
    content: first.join("\n"),
  },
  {
    title,
    author: people.perseus,
    createdAt: "2026-12-02T11:00:00Z",
    note: "Follows D-00019-WEB. Adds the preview, the sum with an example, and what a refused card leaves in place.",
    content: second.join("\n"),
  },
];
