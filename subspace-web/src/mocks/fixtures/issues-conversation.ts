/** Comments, activity and to-dos on the sample issues. */
import { decisionId } from "./decisions.ts";
import { sampleFiles } from "./files.ts";

import type { Comment } from "@/integrations/issues/types.ts";
import type { PersonKey } from "./issues.ts";

export interface CommentSeed {
  readonly id: string;
  readonly issue: string;
  readonly kind?: Comment["kind"];
  readonly needsAttention?: boolean;
  /** The root comment's id, for a reply. */
  readonly parent?: string;
  readonly author: PersonKey;
  readonly body: string;
  readonly at: string;
  readonly editedAt?: string;
  readonly deleted?: boolean;
  readonly resolvedBy?: PersonKey;
  /** Attachment ids from the sample files (`files.ts`). */
  readonly media?: readonly string[];
}

/** A sample comment's id. */
export function commentId(n: number) {
  return `00000000-0000-4000-8000-0000000006${String(n).padStart(2, "0")}`;
}

export const commentSeeds: readonly CommentSeed[] = [
  {
    id: commentId(1),
    issue: "PLAT-31",
    author: "rui",
    body: "Should the stream share the API's sign-in, or get its own token? PLAT-12 changes how the token is read.",
    at: "2026-11-28T10:05:00Z",
  },
  {
    id: commentId(2),
    issue: "PLAT-31",
    parent: commentId(1),
    author: "ada",
    body: "Share it. Scope the token to **reading issues** and nothing else.",
    at: "2026-11-28T11:20:00Z",
  },
  {
    id: commentId(3),
    issue: "PLAT-31",
    author: "perseus",
    body: "The stream now sends a keepalive every 15 seconds. Ready for review.",
    at: "2026-11-29T15:42:00Z",
    resolvedBy: "rui",
    media: sampleFiles.flatMap((file) =>
      file.fileName === "dashboard-mock-up.png" ? [file.id] : [],
    ),
  },
  {
    id: commentId(4),
    issue: "PLAT-31",
    author: "ada",
    body: "Proxies buffer responses unless told not to: send `X-Accel-Buffering: no` with the stream.",
    at: "2026-12-01T09:12:00Z",
    editedAt: "2026-12-01T09:30:00Z",
  },
  {
    id: commentId(5),
    issue: "PLAT-31",
    parent: commentId(4),
    author: "rui",
    body: "",
    at: "2026-12-01T10:02:00Z",
    deleted: true,
  },
  {
    id: commentId(6),
    issue: "PLAT-4",
    author: "lynx",
    body: "Lists refresh after a change in under a second on the test project.",
    at: "2026-12-02T14:00:00Z",
  },
  {
    id: commentId(7),
    issue: "PLAT-3",
    author: "lynx",
    kind: "status",
    body: "The stream reconnects after a network drop. Testing a longer outage now.",
    at: "2026-12-01T10:00:00Z",
    editedAt: "2026-12-01T11:23:00Z",
  },
  {
    id: commentId(8),
    issue: "PLAT-3",
    author: "rui",
    parent: commentId(7),
    body: "Can you check whether queued events arrive in order?",
    at: "2026-12-01T11:24:00Z",
  },
  {
    id: commentId(9),
    issue: "PLAT-3",
    author: "lynx",
    kind: "update",
    body: "Paused the test connection for one minute.",
    at: "2026-12-01T11:28:00Z",
  },
  {
    id: commentId(10),
    issue: "PLAT-3",
    author: "lynx",
    kind: "update",
    body: "Queued five changes during the outage.",
    at: "2026-12-01T11:29:00Z",
  },
  {
    id: commentId(11),
    issue: "PLAT-3",
    author: "lynx",
    kind: "update",
    body: "All five events arrived in order.",
    at: "2026-12-01T11:31:00Z",
  },
  {
    id: commentId(12),
    issue: "PLAT-3",
    author: "perseus",
    needsAttention: true,
    body: "Should we also test a five-minute outage before release?",
    at: "2026-12-01T11:34:00Z",
  },
];

export interface ActivitySeed {
  readonly issue: string;
  readonly kind: string;
  readonly actor: PersonKey;
  readonly at: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

export const activitySeeds: readonly ActivitySeed[] = [
  {
    issue: "PLAT-31",
    kind: "issue.changed",
    actor: "ada",
    at: "2026-11-24T09:30:00Z",
    data: { fields: ["assigneeId", "readyForAgents"] },
  },
  {
    issue: "PLAT-31",
    kind: "issue.changed",
    actor: "perseus",
    at: "2026-11-25T08:15:00Z",
    data: {
      fields: ["stateId"],
      previousStateId: "00000000-0000-4000-8000-000000000513",
      stateId: "00000000-0000-4000-8000-000000000514",
    },
  },
  {
    issue: "PLAT-31",
    kind: "decision.logged",
    actor: "ada",
    at: "2026-11-28T12:00:00Z",
    // D-00042-PLAT, which links PLAT-31.
    data: { decisionId: decisionId(42) },
  },
  {
    issue: "PLAT-31",
    kind: "item.completed",
    actor: "perseus",
    at: "2026-11-29T15:40:00Z",
    data: { todoId: "00000000-0000-4000-8000-000000000901" },
  },
  {
    issue: "PLAT-31",
    kind: "issue.changed",
    actor: "ada",
    at: "2026-12-01T09:00:00Z",
    data: { fields: ["priority", "labelIds"] },
  },
  {
    issue: "PLAT-1",
    kind: "issue.state-derived",
    actor: "perseus",
    at: "2026-11-25T08:15:00Z",
    data: { stateId: "00000000-0000-4000-8000-000000000514" },
  },
];

export interface TodoSeed {
  readonly id: string;
  readonly issue: string;
  readonly text: string;
  readonly done: boolean;
  readonly by: PersonKey;
}

function todoId(n: number) {
  return `00000000-0000-4000-8000-0000000009${String(n).padStart(2, "0")}`;
}

export const todoSeeds: readonly TodoSeed[] = [
  {
    id: todoId(1),
    issue: "PLAT-31",
    text: "Add the events endpoint",
    done: true,
    by: "perseus",
  },
  {
    id: todoId(2),
    issue: "PLAT-31",
    text: "Send a keepalive every 15 seconds",
    done: false,
    by: "perseus",
  },
  {
    id: todoId(3),
    issue: "PLAT-31",
    text: "Close the stream after three minutes",
    done: false,
    by: "perseus",
  },
  {
    id: todoId(4),
    issue: "PLAT-31",
    text: "Write the runbook",
    done: false,
    by: "ada",
  },
  {
    id: todoId(5),
    issue: "PLAT-4",
    text: "Watch the projects a list shows",
    done: false,
    by: "ada",
  },
];
