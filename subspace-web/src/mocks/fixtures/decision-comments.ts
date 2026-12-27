/** Discussion on the sample decisions, oldest first in each thread. */
import { decisionReplyId, decisionThreadId } from "./notifications.ts";
import { webDecisionCommentSeeds } from "./web/decision-comments.ts";

import type { PersonKey } from "./issues.ts";

export interface DecisionCommentSeed {
  readonly id: string;
  /** The decision's identifier. */
  readonly decision: string;
  readonly author: PersonKey;
  readonly body: string;
  readonly at: string;
  readonly kind?: "comment" | "update";
  readonly parent?: string;
  readonly needsAttention?: boolean;
}

function sessionsComment(n: number) {
  return `00000000-0000-4000-8000-00000000091${String(n)}`;
}

export const decisionCommentSeeds: readonly DecisionCommentSeed[] = [
  {
    id: decisionThreadId,
    decision: "D-00042-PLAT",
    author: "ada",
    body: "Will an agent lose its connection when its token changes?",
    at: "2026-12-02T10:40:00Z",
  },
  {
    id: decisionReplyId,
    decision: "D-00042-PLAT",
    parent: decisionThreadId,
    author: "rui",
    body: "No. It gets the next token a day before the old one ends. I tried it for a week with a token that lasts an hour, and nothing dropped.",
    at: "2026-12-02T11:05:00Z",
  },
  {
    id: sessionsComment(0),
    decision: "D-00041-PLAT",
    author: "lynx",
    kind: "update",
    body: "Started the restart test.",
    at: "2026-12-01T10:20:00Z",
  },
  {
    id: sessionsComment(1),
    decision: "D-00041-PLAT",
    author: "lynx",
    kind: "update",
    body: "Restarted both test servers.",
    at: "2026-12-01T10:24:00Z",
  },
  {
    id: sessionsComment(2),
    decision: "D-00041-PLAT",
    author: "lynx",
    kind: "update",
    body: "All sessions survived the restart.",
    at: "2026-12-01T10:31:00Z",
  },
  {
    id: sessionsComment(4),
    decision: "D-00041-PLAT",
    author: "lynx",
    needsAttention: true,
    body: "Should we include the retry results in the design?",
    at: "2026-12-01T10:35:00Z",
  },
  ...webDecisionCommentSeeds,
];
