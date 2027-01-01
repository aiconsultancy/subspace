import type { IssueChangeAction } from "@/lib/live/live-updates.ts";

type Part = "comment" | "decision" | "todo";

const actionParts: Readonly<Partial<Record<IssueChangeAction, Part>>> = {
  commentCreated: "comment",
  commentDeleted: "comment",
  commentEdited: "comment",
  commentResolutionChanged: "comment",
  decisionLogged: "decision",
  issueTodoCompleted: "todo",
  issueTodoCreated: "todo",
  issueTodoDeleted: "todo",
  issueTodoReopened: "todo",
  issueTodosReordered: "todo",
  issueTodoUpdated: "todo",
};

const parts: ReadonlyMap<string, Part> = new Map(Object.entries(actionParts));

/**
 * What an issue change is about. "issue" can be anything about it: the API
 * sends `issueUpdated` for whatever has no action of its own, and a newer API
 * can send an action that is not known here.
 */
export function changedPart(action: string) {
  return parts.get(action) ?? "issue";
}
