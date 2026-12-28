/** Comments and to-dos on the Customer portal's issues. */
import { webId } from "./ids.ts";

import type {
  CommentSeed,
  TodoSeed,
} from "@/mocks/fixtures/issues-conversation.ts";

function comment(n: number) {
  return webId("comment", n);
}

const changePlan: readonly CommentSeed[] = [
  {
    id: comment(1),
    issue: "WEB-3",
    author: "joe",
    body: "What I hear most from customers: they do not mind paying more, they mind not knowing how much. Please show the amount before the button.",
    at: "2026-11-24T10:12:00Z",
  },
  {
    id: comment(2),
    issue: "WEB-3",
    parent: comment(1),
    author: "perseus",
    body: "Understood. The API can work out the exact charge before anyone confirms, so the page shows the same number that we take. I will write it into WEB-DOC-2.",
    at: "2026-11-24T10:31:00Z",
  },
  {
    id: comment(3),
    issue: "WEB-3",
    author: "rui",
    body: "One thing to settle first: does a change start now, or at the next renewal? The sums are different. Perseus, can you raise it as a decision so that it is not lost in this thread?",
    at: "2026-11-26T14:02:00Z",
    resolvedBy: "rui",
  },
  {
    id: comment(4),
    issue: "WEB-3",
    parent: comment(3),
    author: "perseus",
    body: "Raised as D-00019-WEB, with three options and what each one costs us.",
    at: "2026-11-26T14:20:00Z",
  },
  {
    id: comment(5),
    issue: "WEB-3",
    author: "jane",
    body: "I sent revision 2 of the design back. It hides the price of the change, and on a phone the plan you have now scrolls out of sight. My notes are on D-00020-WEB.",
    at: "2026-12-01T16:14:00Z",
  },
  {
    id: comment(6),
    issue: "WEB-3",
    parent: comment(5),
    author: "lynx",
    body: "Revision 3 fixes both. The amounts sit beside the plans on a wide screen and directly above the button on a phone, and the current plan stays at the top. It is ready for you or Joe on D-00021-WEB.",
    at: "2026-12-02T09:34:00Z",
  },
  {
    id: comment(7),
    issue: "WEB-3",
    author: "perseus",
    kind: "status",
    body: "The page works against the test API with the revision 3 design. Three things wait for people: the design (D-00021-WEB), teams that are too big for the smaller plan (D-00024-WEB), and the release plan (D-00023-WEB).",
    at: "2026-12-03T15:32:00Z",
  },
  {
    id: comment(8),
    issue: "WEB-3",
    author: "lynx",
    kind: "update",
    body: "Checked the sums against 40 past changes that support made by hand. 38 match to the penny; two were rounded by hand at the time.",
    at: "2026-12-03T16:05:00Z",
  },
  {
    id: comment(9),
    issue: "WEB-3",
    author: "perseus",
    needsAttention: true,
    body: "Joe, D-00024-WEB decides what the last screen says when a team is too big for the plan it picked. I can finish the page tomorrow if you answer today.",
    at: "2026-12-03T16:20:00Z",
  },
];

const others: readonly CommentSeed[] = [
  {
    id: comment(20),
    issue: "WEB-2",
    author: "lynx",
    body: "Invoices are on the Billing page for the 20 test customers. Screenshots of the page before and after, and at phone width, are in Evidence.",
    at: "2026-11-19T11:05:00Z",
  },
  {
    id: comment(21),
    issue: "WEB-2",
    author: "joe",
    body: "Larkfield Studio found their June invoice in ten seconds while I was on the call. Thank you both.",
    at: "2026-11-20T15:02:00Z",
  },
  {
    id: comment(22),
    issue: "WEB-4",
    author: "ada",
    body: "What happens when one of three addresses refuses the email? We should not stop at the first failure.",
    at: "2026-12-02T10:18:00Z",
    resolvedBy: "ada",
  },
  {
    id: comment(23),
    issue: "WEB-4",
    parent: comment(22),
    author: "lynx",
    body: "Each address is sent on its own, and Billing marks the one that failed. I added a test with a refusing address and a screenshot of the page.",
    at: "2026-12-02T11:46:00Z",
  },
  {
    id: comment(24),
    issue: "WEB-4",
    author: "lynx",
    body: "Ready for review: marsh/portal#23.",
    at: "2026-12-03T12:40:00Z",
  },
  {
    id: comment(25),
    issue: "WEB-5",
    author: "ada",
    body: "This changes how the page feels. Please keep the timings with the issue, so we notice if it slows down again.",
    at: "2026-11-26T14:40:00Z",
  },
  {
    id: comment(26),
    issue: "WEB-7",
    author: "rui",
    body: "Charge and plan change must succeed or fail together. If the card is refused, the customer keeps the plan they had.",
    at: "2026-12-01T09:25:00Z",
  },
  {
    id: comment(27),
    issue: "WEB-7",
    parent: comment(26),
    author: "lynx",
    body: "Agreed, and tested: a refused card leaves the plan, the limits and the next invoice as they were.",
    at: "2026-12-03T15:05:00Z",
  },
  {
    id: comment(28),
    issue: "WEB-11",
    author: "perseus",
    body: "Ready for review: marsh/portal#24. The warning went out once at 80% and stayed quiet for the rest of the day, also after the count was reset.",
    at: "2026-12-03T10:50:00Z",
  },
  {
    id: comment(29),
    issue: "WEB-17",
    author: "ada",
    body: "Tomorrow we send the first email about the new Billing pages. Nothing else moves until D-00023-WEB is signed off.",
    at: "2026-12-03T09:05:00Z",
  },
  {
    id: comment(30),
    issue: "WEB-1",
    author: "joe",
    body: "Support tells me that invoice questions have halved among the 200 invited customers. Changing plan is what they ask for next.",
    at: "2026-11-30T09:40:00Z",
  },
  {
    id: comment(31),
    issue: "WEB-1",
    author: "perseus",
    kind: "update",
    body: "Three of eight are done. WEB-4 is in review, and WEB-3 and WEB-7 are being built. Next: the design (D-00021-WEB) and the release plan (D-00023-WEB) need their sign-offs before 14 December.",
    at: "2026-12-03T14:12:00Z",
  },
  {
    id: comment(32),
    issue: "WEB-26",
    author: "rui",
    body: "An invitation that has expired comes back without a date, and the page does not expect that. Only the Team page reads it, so this does not hold up the release. Perseus, please take it after WEB-3.",
    at: "2026-12-03T09:20:00Z",
  },
  {
    id: comment(33),
    issue: "WEB-28",
    author: "moss",
    kind: "status",
    body: "Everything here is completed: WEB-29, WEB-30 and WEB-31 are done, with evidence on each. The release plan (D-00023-WEB) can go forward in steps, and back in under a minute.",
    at: "2026-12-03T16:52:00Z",
  },
];

export const webCommentSeeds: readonly CommentSeed[] = [
  ...changePlan,
  ...others,
];

function todos(
  issue: string,
  first: number,
  by: TodoSeed["by"],
  items: readonly (readonly [text: string, doneAt: string | null])[],
): TodoSeed[] {
  return items.map(([text, doneAt], index) => ({
    id: webId("todo", first + index),
    issue,
    text,
    done: doneAt !== null,
    ...(doneAt !== null && { doneAt }),
    by,
  }));
}

export const webTodoSeeds: readonly TodoSeed[] = [
  ...todos("WEB-3", 1, "perseus", [
    ["Show the plans with the current one marked", "2026-11-25T16:00:00Z"],
    [
      "Ask the API for the charge before the customer confirms",
      "2026-12-01T11:30:00Z",
    ],
    ["Lay the page out as revision 3 of the design", "2026-12-02T17:10:00Z"],
    ["Say what to do when a team is too big for the smaller plan", null],
    ["Try the whole change with a test card that is refused", null],
  ]),
  ...todos("WEB-4", 11, "lynx", [
    ["Send one email for each payment", "2026-12-01T10:00:00Z"],
    ["Mark an address that refuses the email", "2026-12-02T11:40:00Z"],
    ["Check the email in a dark mail app", "2026-12-03T12:20:00Z"],
  ]),
  ...todos("WEB-7", 21, "lynx", [
    ["Work out the days left in the period", "2026-12-01T15:00:00Z"],
    ["Take the payment and change the plan together", "2026-12-03T14:50:00Z"],
    ["Refuse a second change while the first is running", null],
  ]),
  ...todos("WEB-18", 31, "joe", [
    ["How to read an invoice", "2026-12-02T15:30:00Z"],
    ["How to change plan", null],
    ["What a part-month charge is", null],
  ]),
];
