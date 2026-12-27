/** Takes issues out of the cycles that a new cycle schedule ends. */
import { cyclesByProject } from "@/mocks/fixtures/cycles.ts";
import { signedInPerson } from "@/mocks/scope.ts";

import { liveChange } from "./issues-rules.ts";
import { issueStore, recordActivity, stateOf } from "./issues-store.ts";

const closedTypes = new Set<string>(["completed", "canceled", "duplicate"]);

/**
 * Takes the issues out of the cycles that a new schedule ends, and counts
 * them. Like the API, turning cycles off ends the current one, whose closed
 * issues stay with it, and an upcoming cycle that goes gives up all it has.
 * The cycles themselves are fixtures, so the ended one still reads as current.
 */
export function releaseIssues(
  projectKey: string,
  next: { readonly enabled: boolean; readonly cyclesAhead: number },
) {
  const cycles = cyclesByProject[projectKey] ?? [];
  const current = cycles.find(({ state }) => state === "current");

  const removed = cycles
    .filter(({ state }) => state === "upcoming")
    .slice(next.enabled ? next.cyclesAhead : 0);

  const released = issueStore().issues.filter((issue) => {
    if (issue.projectKey !== projectKey) return false;

    if (removed.some(({ number }) => number === issue.cycleNumber)) return true;

    return (
      !next.enabled &&
      issue.cycleNumber === current?.number &&
      issue.archivedAt === null &&
      !closedTypes.has(stateOf(issue).type)
    );
  });

  for (const issue of released) {
    const previous = cycles.find(({ number }) => number === issue.cycleNumber);

    issue.cycleNumber = null;
    issue.version += 1;
    issue.updatedAt = new Date().toISOString();
    recordActivity(issue, "issue.changed", signedInPerson().id, {
      fields: ["cycleId"],
      previousCycleId: previous?.id,
      cycleId: null,
    });
    liveChange(issue, "issue.changed");
  }

  return released.length;
}
