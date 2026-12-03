import { type Member } from "../../identity";

export type RelayedCrew = { readonly name: string; readonly model: string };

/** The record `addActivity` writes, before either backend's storage. */
export type IssueActivity = {
  readonly organisationId: string;
  readonly issueId: string;
  readonly actorId: string | null;
  readonly source: "rest" | "mcp" | "github";
  readonly kind: string;
  readonly data: Record<string, unknown>;
  readonly relayedCrew: RelayedCrew | null;
};

/**
 * The single conversion of a request's actor, sign-in source and relayed crew into an activity.
 * A missing actor is the GitHub integration, whatever sign-in source the caller carried.
 */
export function issueActivityInput(
  member: Pick<Member, "organisationId" | "source" | "relayedCrew"> & {
    readonly id: string | null;
  },
  issueId: string,
  kind: string,
  data: Record<string, unknown> = {},
): IssueActivity {
  return {
    organisationId: member.organisationId,
    issueId,
    actorId: member.id,
    source: member.id ? (member.source ?? "rest") : "github",
    kind,
    data,
    relayedCrew: member.relayedCrew ?? null,
  };
}

/** The stored `data`, with the relayed crew the PostgreSQL trigger and SQLite inbox both read. */
export function activityData(activity: IssueActivity): Record<string, unknown> {
  return activity.relayedCrew
    ? { ...activity.data, relayedCrew: activity.relayedCrew }
    : activity.data;
}

export const activityActorType = (
  actorId: string | null,
  actorRank: string | null,
): "integration" | "agent" | "human" =>
  actorId === null ? "integration" : actorRank !== null ? "agent" : "human";

const ownAction = (actions: Readonly<Record<string, string>>, kind: string) =>
  Object.hasOwn(actions, kind) ? actions[kind] : undefined;

const auditActions: Readonly<Record<string, string>> = {
  "issue.created": "issueCreated",
  "issue.state-derived": "issueStatusChanged",
  "issue.archived": "issueArchived",
  "issue.unarchived": "issueUnarchived",
  "issue.moved": "issueMoved",
  "comment.created": "issueCommentAdded",
  "comment.edited": "issueCommentEdited",
  "comment.deleted": "issueCommentDeleted",
  "comment.resolved": "issueCommentResolutionChanged",
  "decision.logged": "decisionLogged",
  "item.created": "issueTodoAdded",
  "item.removed": "issueTodoDeleted",
  "item.edited": "issueTodoUpdated",
  "item.completed": "issueTodoCompleted",
  "item.reopened": "issueTodoReopened",
  "item.moved": "issueTodosReordered",
};

/** The audit action, which keeps its own names apart from the live event's. */
export function auditAction(activity: IssueActivity): string {
  if (activity.kind === "issue.changed")
    return Object.hasOwn(activity.data, "previousStateId") || activity.source === "github"
      ? "issueStatusChanged"
      : "issueUpdated";
  return ownAction(auditActions, activity.kind) ?? activity.kind;
}

const eventActions: Readonly<Record<string, string>> = {
  "issue.created": "issueCreated",
  "issue.changed": "issueUpdated",
  "issue.state-derived": "issueUpdated",
  "issue.archived": "issueArchived",
  "issue.unarchived": "issueUnarchived",
  "issue.moved": "issueMoved",
  "comment.created": "commentCreated",
  "decision.logged": "decisionLogged",
  "item.created": "issueTodoCreated",
  "item.removed": "issueTodoDeleted",
  "item.moved": "issueTodosReordered",
  "item.edited": "issueTodoUpdated",
  "item.completed": "issueTodoCompleted",
  "item.reopened": "issueTodoReopened",
  "comment.edited": "commentEdited",
  "comment.deleted": "commentDeleted",
  "comment.resolved": "commentResolutionChanged",
  "pull-request.linked": "pullRequestLinked",
  "pull-request.updated": "pullRequestUpdated",
  "pull-request.unlinked": "pullRequestUpdated",
};

/** The live issue event's action, which differs from the audit action for state changes. */
export const eventAction = (kind: string): string =>
  ownAction(eventActions, kind) ?? "issueUpdated";

/** JSONB's `?`: an object key, an array element or a string equal to the key. */
export const hasField = (value: unknown, key: string): boolean => {
  if (Array.isArray(value)) return value.includes(key);
  if (typeof value === "object" && value !== null) return Object.hasOwn(value, key);
  return value === key;
};
