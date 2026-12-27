/** Discussion on the Customer portal's decisions. */
import { webId } from "./ids.ts";

import type { DecisionCommentSeed } from "@/mocks/fixtures/decision-comments.ts";

function comment(n: number) {
  return webId("decisionComment", n);
}

export const webDecisionCommentSeeds: readonly DecisionCommentSeed[] = [
  {
    id: comment(1),
    decision: "D-00019-WEB",
    author: "joe",
    body: "How much do we give back today when a plan goes down in the middle of a month?",
    at: "2026-11-26T15:05:00Z",
  },
  {
    id: comment(2),
    decision: "D-00019-WEB",
    parent: comment(1),
    author: "perseus",
    body: "£612 in October, over 18 part refunds. Each one took support about 20 minutes. With the first option there are none.",
    at: "2026-11-26T15:09:00Z",
  },
  {
    id: comment(3),
    decision: "D-00021-WEB",
    author: "lynx",
    kind: "update",
    body: "Both widths are in the document. Compare it with revision 2 to see what moved.",
    at: "2026-12-02T09:33:00Z",
  },
  {
    id: comment(4),
    decision: "D-00021-WEB",
    author: "joe",
    body: "The amounts are where I would look for them. Jane, both notes were yours, so I would rather you had the last word.",
    at: "2026-12-03T10:02:00Z",
  },
  {
    id: comment(5),
    decision: "D-00021-WEB",
    parent: comment(4),
    author: "jane",
    body: "I will read it on a small phone this evening and answer tonight.",
    at: "2026-12-03T14:20:00Z",
  },
  {
    id: comment(6),
    decision: "D-00023-WEB",
    author: "rui",
    body: "Signed off. I am on duty on 14 and 15 December, and I can take everyone back to the old page alone if I have to.",
    at: "2026-12-03T11:31:00Z",
  },
  {
    id: comment(7),
    decision: "D-00023-WEB",
    author: "jane",
    body: "Signed off. Step 1 waits for the design (D-00021-WEB), which is how I want it.",
    at: "2026-12-03T14:13:00Z",
  },
  {
    id: comment(8),
    decision: "D-00023-WEB",
    author: "perseus",
    needsAttention: true,
    body: "Ada, yours is the last of the three. The first email to customers is ready to go tomorrow at 10:00.",
    at: "2026-12-03T14:16:00Z",
  },
  {
    id: comment(9),
    decision: "D-00024-WEB",
    author: "jane",
    body: "I would ask first. Someone who loses access without a warning writes to support, and that is what we are trying to stop.",
    at: "2026-12-03T15:48:00Z",
  },
  {
    id: comment(10),
    decision: "D-00018-WEB",
    author: "rui",
    body: "Signed off. Every invoice is checked against the stored one before the 200 see it.",
    at: "2026-11-18T11:49:00Z",
  },
  {
    id: comment(11),
    decision: "D-00018-WEB",
    author: "ada",
    body: "That makes three of three. Perseus, please open it to the 20 test customers.",
    at: "2026-11-18T13:26:00Z",
  },
  {
    id: comment(12),
    decision: "D-00022-WEB",
    author: "rui",
    body: "Signed off. Revision 1 did not say what happens when the card is refused, and this one does.",
    at: "2026-12-02T15:41:00Z",
  },
];
