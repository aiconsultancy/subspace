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

type Ancestor = { readonly issue: TrackerIssue; readonly depth: number; derived?: true };

/**
 * Derives each ancestor tracker's state from its active children and records every change in the
 * caller's transaction. Normal issues and archived trackers are ascended through but not changed.
 * Returns what it read, by issue ID, with a mark on each tracker that it changed.
 */
export function refreshTrackerStates(
  store: TrackerRefreshStore,
  candidates: readonly (string | null)[],
) {
  return Effect.gen(function* () {
    const ancestry = new Map<string, Ancestor>();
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
    for (const ancestor of [...ancestry.values()].sort((a, b) => b.depth - a.depth)) {
      const { issue } = ancestor;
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
      ancestor.derived = true;
    }
    return ancestry;
  });
}

/**
 * The other issues whose links a write changed and that nothing tells of it yet. A parent hears of a
 * sub-issue by that one's own event if it is now in the parent's project, and a tracker whose state
 * was derived again has an event of its own. One can be named twice: a hint goes to each once.
 */
export function untoldIssues(
  ancestry: ReadonlyMap<string, Ancestor>,
  projectId: string,
  parentIds: readonly (string | null)[],
  relatedIds: readonly string[] = [],
) {
  const parents = parentIds.flatMap((id) => {
    const parent = id && ancestry.get(id);
    return parent && parent.issue.projectId !== projectId ? [parent.issue.id] : [];
  });
  return [...relatedIds, ...parents].filter((id) => !ancestry.get(id)?.derived);
}
