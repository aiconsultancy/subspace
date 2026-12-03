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
    for (const initial of new Set(candidates)) {
      let id = initial;
      while (id) {
        const issue = yield* store.issue(id);
        if (!issue) return yield* Effect.fail(problem(404, "Issue not found."));
        id = issue.parentId;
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
    }
  });
}
