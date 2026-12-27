import { HttpResponse, http } from "msw";

import {
  cycleFieldKeys,
  cycleLengths,
  cyclesAhead,
  startDays,
} from "@/lib/cycle-options.ts";
import { isRecord } from "@/lib/is-record.ts";
import { cyclesByProject } from "@/mocks/fixtures/cycles.ts";
import { mockRoute, problem } from "@/mocks/http.ts";
import { signedInPerson } from "@/mocks/scope.ts";

import { issueStore, recordActivity, stateOf } from "./issues-store.ts";
import { writable } from "./project-guard.ts";
import { saveProject } from "./project-store.ts";

import type { Project } from "@/integrations/projects/types.ts";

function readSettings(body: Record<string, unknown>) {
  const { enabled, carryOver } = body;

  const lengthWeeks = cycleLengths.find(
    (length) => length === body["lengthWeeks"],
  );

  const ahead = cyclesAhead.find((count) => count === body["cyclesAhead"]);
  const startDay = startDays.find((day) => day === body["startDay"]);

  if (
    typeof enabled !== "boolean" ||
    typeof carryOver !== "boolean" ||
    !lengthWeeks ||
    !ahead ||
    !startDay
  )
    return null;

  return { enabled, lengthWeeks, startDay, cyclesAhead: ahead, carryOver };
}

type Schedule = Project["cycleSettings"];

// Count upcoming slots plus a current cycle when first enabling on today's
// UTC weekday.
function changes(previous: Schedule, next: Schedule) {
  const before = previous.enabled ? previous.cyclesAhead : 0;
  const after = next.enabled ? next.cyclesAhead : 0;
  const today = startDays[(new Date().getUTCDay() + 6) % 7];

  const startsNow =
    !previous.enabled && next.enabled && today === next.startDay;

  const retimed =
    previous.startDay !== next.startDay ||
    previous.lengthWeeks !== next.lengthWeeks;

  return {
    cyclesCreated: Math.max(0, after - before) + Number(startsNow),
    cyclesRemoved: Math.max(0, before - after),
    cyclesRedated: retimed ? Math.min(before, after) : 0,
  };
}

const closedTypes = new Set<string>(["completed", "canceled", "duplicate"]);

/**
 * Takes the issues out of the cycles that a new schedule ends, and counts
 * them. Like the API, turning cycles off ends the current one, whose closed
 * issues stay with it, and an upcoming cycle that goes gives up all it has.
 */
function releaseIssues(projectKey: string, next: Schedule) {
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
    issue.cycleNumber = null;
    issue.version += 1;
    issue.updatedAt = new Date().toISOString();
    recordActivity(issue, "issue.changed", signedInPerson().id, {
      fields: ["cycleId"],
    });
  }

  return released.length;
}

export const handlers = [
  http.put<{ reference: string }>(
    "*/api/v1/projects/:reference/cycle-settings",
    mockRoute(async ({ request, params }) => {
      const body: unknown = await request.json();
      const version = isRecord(body) ? body["version"] : null;
      const cycleSettings = isRecord(body) ? readSettings(body) : null;

      if (
        !cycleSettings ||
        typeof version !== "number" ||
        !Number.isInteger(version) ||
        version < 1 ||
        version > 2_147_483_647
      )
        return problem(400, "The request contains invalid fields.");

      const project = writable(params.reference, version);

      if (project instanceof Response) return project;
      const previous = project.cycleSettings;

      const changed = cycleFieldKeys.some(
        (key) => previous[key] !== cycleSettings[key],
      );

      return HttpResponse.json({
        project: changed ? saveProject(project, { cycleSettings }) : project,
        changes: {
          ...changes(previous, cycleSettings),
          issuesReleased: releaseIssues(project.key, cycleSettings),
        },
      });
    }),
  ),
];
