const commentActions: ReadonlySet<string | null> = new Set([
  "comment.created",
  "comment.deleted",
  "comment.edited",
]);

/**
 * Whether the action of a `decisionChanged` event can change the decision
 * itself. Its comments do not: no list, count or status shows them. A newer
 * API can send an action that is not known here, which can be any change.
 */
export function changesDecision(action: string | null) {
  return !commentActions.has(action);
}
