/** The status steps across the top of a project's overview, and its byline. */
import { formatDate } from "@/lib/format/dates.ts";

import type { ProjectStatus } from "@/integrations/projects/types.ts";

export interface ProjectStep {
  readonly id: string;
  readonly name: string;
  readonly past: boolean;
  readonly current: boolean;
}

const path = [
  ["backlog", "Backlog"],
  ["planned", "Planned"],
  ["started", "Started"],
  ["completed", "Completed"],
] as const;

/**
 * Backlog, Planned, Started, Completed, with the current one marked and
 * those before it past. Paused sits between Started and Completed; a
 * cancelled project ends at Cancelled and claims no progress.
 */
export function projectSteps(status: ProjectStatus): ProjectStep[] {
  if (status === "canceled")
    return [
      ...path.slice(0, 3).map(([id, name]) => ({
        id,
        name,
        past: false,
        current: false,
      })),
      { id: "canceled", name: "Cancelled", past: false, current: true },
    ];

  const steps: readonly (readonly [string, string])[] =
    status === "paused"
      ? [...path.slice(0, 3), ["paused", "Paused"], path[3]]
      : path;

  const at = steps.findIndex(([id]) => id === status);

  return steps.map(([id, name], index) => ({
    id,
    name,
    past: index < at,
    current: index === at,
  }));
}

/**
 * The line under a project's name: "Led by Ada Kim · 1 Oct 2026 to 29 Jan
 * 2027", "From …" or "Target …" with one date; empty with nothing to say.
 */
export function projectByline(
  lead: string | null,
  start: string | null,
  target: string | null,
) {
  const parts: string[] = [];

  if (lead !== null) parts.push(`Led by ${lead}`);

  if (start !== null && target !== null)
    parts.push(`${formatDate(start)} to ${formatDate(target)}`);
  else if (start !== null) parts.push(`From ${formatDate(start)}`);
  else if (target !== null) parts.push(`Target ${formatDate(target)}`);

  return parts.join(" · ");
}
