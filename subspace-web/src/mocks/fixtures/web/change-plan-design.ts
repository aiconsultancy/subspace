/** WEB-DOC-1, the Change plan design: a sketch in words, then two drawn rounds. */
import { people } from "@/mocks/fixtures/people.ts";

import { changePlanScreens } from "./files.ts";

import type { RevisionSeed } from "@/mocks/fixtures/document-seeds.ts";
import type { SampleFile } from "@/mocks/fixtures/files.ts";

const title = "Change plan";

function shown(alternative: string, file: SampleFile) {
  return `![${alternative}](subspace-media:${file.id})`;
}

const problem = [
  "# The problem",
  "",
  "A customer who outgrows their plan writes to support, waits about two working days, and then gets a bill they did not expect. WEB-3 lets them do it alone.",
];

const first = [
  ...problem,
  "",
  "# What the page needs",
  "",
  "- Every plan beside the one they have, with its price and limits.",
  "- One clear way to confirm, and one to leave without changing anything.",
  "- The same steps on a phone.",
  "",
  "# Not drawn yet",
  "",
  "Screens follow once we know when a change takes effect.",
];

const [wide2, narrow2] = changePlanScreens.second;
const [wide3, narrow3] = changePlanScreens.third;

const second = [
  ...problem,
  "",
  "# On a wide screen",
  "",
  "Three plans side by side. The customer chooses one, then confirms it in the panel below.",
  "",
  shown("The Change plan page with three plans side by side", wide2),
  "",
  "# On a phone",
  "",
  "The plans stack, smallest first. The confirmation comes after the last one.",
  "",
  shown("The Change plan page on a phone, with the plans stacked", narrow2),
  "",
  "# What happens next",
  "",
  "The page thanks the customer. Their new price is on the next invoice.",
  "",
  "# How we will know it works",
  "",
  "Support gets fewer than 10 plan changes a month. It had 61 in October.",
];

const third = [
  ...problem,
  "",
  "# On a wide screen",
  "",
  "The plans are a list on the left, with the one they have marked. **What you will pay** stays on the right: the amount today, and the amount from the renewal date.",
  "",
  shown(
    "The Change plan page with the plans in a list and the amounts beside them",
    wide3,
  ),
  "",
  "# On a phone",
  "",
  "The plan they have stays at the top while they compare. The amounts sit directly above the button.",
  "",
  shown(
    "The Change plan page on a phone, with the current plan at the top and the amounts above the button",
    narrow3,
  ),
  "",
  "# What the words say",
  "",
  "| When the customer picks | The page says |",
  "| --- | --- |",
  "| A bigger plan | “Business starts as soon as you confirm”, and what we charge today |",
  "| A smaller plan | “Starter starts on 14 December”, and that nothing is charged today |",
  "| A plan that is too small for the team | Not settled; Joe decides |",
  "",
  "# What happens next",
  "",
  "The page thanks the customer and links to the receipt (WEB-4). A smaller plan can be cancelled until the renewal date, as D-00019-WEB says.",
  "",
  "# How we will know it works",
  "",
  "Support gets fewer than 10 plan changes a month. It had 61 in October.",
];

export const changePlanDesign: readonly RevisionSeed[] = [
  {
    title,
    author: people.jane,
    createdAt: "2026-11-10T10:00:00Z",
    note: "What the page has to do. No screens yet.",
    content: first.join("\n"),
  },
  {
    title,
    author: people.lynx,
    createdAt: "2026-11-30T10:00:00Z",
    note: "The first full screens, wide and narrow.",
    content: second.join("\n"),
  },
  {
    title,
    author: people.lynx,
    createdAt: "2026-12-02T09:30:00Z",
    note: "Shows what the customer pays and when. Keeps the current plan in view on a phone. Both were asked for on D-00020-WEB.",
    content: third.join("\n"),
  },
];
