import { Effect } from "effect";
import { problem } from "../../problems";
import { trackerState } from "../../trackers";
import type { TrackerIssue, TrackerRefreshStore, TrackerStateType } from "./contract";

export function datesForState(
  state: TrackerStateType,
  existing?: Pick<TrackerIssue, "startedAt" | "completedAt" | "canceledAt">,
) {
  const now = new Date();
  return {
    startedAt: existing?.startedAt ?? (state === "started" || state === "completed" ? now : null),
    completedAt: state === "completed" ? (existing?.completedAt ?? now) : null,
    canceledAt: state === "canceled" ? (existing?.canceledAt ?? now) : null,
  };
}

/**
 * Derives each ancestor tracker's state from its active children and records every change in the
 * caller's transaction. Normal issues and archived trackers are ascended through but not changed.
 */
export function refreshTrackerStates(
  store: TrackerRefreshStore,
  candidates: readonly (string | null)[],
) {
  return Effect.gen(function* () {
    const ancestry = new Map<string, { issue: TrackerIssue; depth: number }>();
    for (const initial of candidates) {
      const path: TrackerIssue[] = [];
      let id = initial;
      let depth = 0;
      while (id) {
        const known = ancestry.get(id);
        if (known) {
          depth = known.depth;
          break;
        }
        const issue = yield* store.issue(id);
        if (!issue) return yield* Effect.fail(problem(404, "Issue not found."));
        path.push(issue);
        id = issue.parentId;
      }
      for (const issue of path.reverse()) {
        depth++;
        ancestry.set(issue.id, { issue, depth });
      }
    }
    // Both branches must settle before their shared parent derives its state.
    for (const { issue } of [...ancestry.values()].sort((a, b) => b.depth - a.depth)) {
      if (issue.type !== "tracker" || issue.archivedAt) continue;
      const type = trackerState(yield* store.activeChildStates(issue.id));
      const state = yield* store.stateOfType(issue.projectId, type);
      if (!state) return yield* Effect.fail(problem(409, "A tracker workflow state is missing."));
      if (state.id === issue.stateId) continue;
      yield* store.changeState(issue.id, {
        stateId: state.id,
        ...datesForState(type, issue),
        version: issue.version + 1,
      });
      yield* store.recordActivity(issue.id, "issue.state-derived", { stateId: state.id });
    }
  });
}
