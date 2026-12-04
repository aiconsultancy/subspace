/** Comments, activity and to-dos on the sample issues. */
import type { PersonKey } from "./issues.ts";

export interface CommentSeed {
  readonly id: string;
  readonly issue: string;
  /** The root comment's id, for a reply. */
  readonly parent?: string;
  readonly author: PersonKey;
  readonly body: string;
  readonly at: string;
  readonly editedAt?: string;
  readonly deleted?: boolean;
  readonly resolvedBy?: PersonKey;
  /** Attachment ids from `issues-files.ts`. */
  readonly media?: readonly string[];
}

function commentId(n: number) {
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
    author: "orion",
    body: "The stream now sends a keepalive every 15 seconds. Ready for review.",
    at: "2026-11-29T15:42:00Z",
    resolvedBy: "rui",
    media: ["00000000-0000-4000-8000-000000000701"],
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
    author: "lyra",
    body: "Lists refresh after a change in under a second on the test project.",
    at: "2026-12-02T14:00:00Z",
  },
];

export interface ActivitySeed {
  readonly issue: string;
  readonly kind: string;
  readonly actor: PersonKey;
  readonly at: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

/** A logged decision, as activity references name it. */
export const loggedDecision = {
  id: "00000000-0000-4000-8000-000000000801",
  identifier: "D-00042-PLAT",
  title: "Share the API's sign-in with the update stream",
  status: "accepted" as const,
};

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
    actor: "orion",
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
    data: { decisionId: loggedDecision.id },
  },
  {
    issue: "PLAT-31",
    kind: "item.completed",
    actor: "orion",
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
    actor: "orion",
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
    by: "orion",
  },
  {
    id: todoId(2),
    issue: "PLAT-31",
    text: "Send a keepalive every 15 seconds",
    done: false,
    by: "orion",
  },
  {
    id: todoId(3),
    issue: "PLAT-31",
    text: "Close the stream after three minutes",
    done: false,
    by: "orion",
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
