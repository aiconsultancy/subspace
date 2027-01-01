import type { LiveEvent } from "@/lib/live/live-updates.ts";

const commentActions: ReadonlySet<string | null> = new Set([
  "comment.created",
  "comment.deleted",
  "comment.edited",
]);

/**
 * Whether an event can change a decision itself. Its comments do not: no
 * list, count or status shows them. A newer API can send an action that is
 * not known here, which can be any change.
 */
export function changesDecision(event: LiveEvent) {
  return event.type === "decisionChanged" && !commentActions.has(event.action);
}
