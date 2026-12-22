/**
 * The options issue forms offer, shared by the drawers and the Properties
 * panel so both build the same lists. Each keeps the value the issue has
 * now, even when the list it comes from lacks it or could not be read.
 */
import { priorityLabels } from "@/lib/format/statuses.ts";

import { inWorkOrder } from "./workflow.ts";

import type {
  EstimateScale,
  Person,
  StateSummary,
  WorkflowState,
} from "@/integrations/issues/types.ts";
import type { Milestone } from "@/integrations/milestones/types.ts";
import type { UserChoice } from "@/integrations/people/types.ts";

/** One option: the value sent to the API and the text shown. */
export interface Choice {
  readonly id: string;
  readonly name: string;
}

/** Puts `current` first when `choices` lacks it. */
export function withCurrent(
  choices: readonly Choice[],
  current: Choice | null,
): Choice[] {
  return current !== null && !choices.some((choice) => choice.id === current.id)
    ? [current, ...choices]
    : [...choices];
}

/** No priority, then urgent to low, as the API numbers them. */
export const priorityChoices: readonly Choice[] = priorityLabels.map(
  (name, value) => ({ id: String(value), name }),
);

/** The priority number for a choice; no priority for anything else. */
export function priorityOf(id: string) {
  const value = Number(id);

  return Number.isInteger(value) && value >= 0 && value <= 4 ? value : 0;
}

export const typeChoices: readonly Choice[] = [
  { id: "issue", name: "Issue" },
  { id: "tracker", name: "Tracker" },
];

/** The workflow's states in work order, keeping the current one. */
export function stateChoices(
  states: readonly WorkflowState[],
  current: StateSummary | null,
): Choice[] {
  return withCurrent(
    inWorkOrder(states).map(({ id, name }) => ({ id, name })),
    current ? { id: current.id, name: current.name } : null,
  );
}

/** Humans who can own the issue (agents never own), keeping the owner and allowing removal. */
export function ownerChoices(
  people: readonly UserChoice[],
  owner: Person | null,
): Choice[] {
  return [
    { id: "", name: "No owner" },
    ...withCurrent(
      people.flatMap((person) =>
        person.kind === "human"
          ? [{ id: person.id, name: person.displayName }]
          : [],
      ),
      owner ? { id: owner.userId, name: owner.displayName } : null,
    ),
  ];
}

/** Unassigned, then the people who can be assigned (agents marked), keeping the assignee. */
export function assigneeChoices(
  people: readonly UserChoice[],
  assignee: Person | null,
): Choice[] {
  return [
    { id: "", name: "Unassigned" },
    ...withCurrent(
      people.map((person) => ({
        id: person.id,
        name:
          person.kind === "agent"
            ? `${person.displayName} (agent)`
            : person.displayName,
      })),
      assignee ? { id: assignee.userId, name: assignee.displayName } : null,
    ),
  ];
}

/** No milestone, then the project's milestones, keeping the issue's. */
export function milestoneChoices(
  milestones: readonly Milestone[],
  currentId: string | null,
): Choice[] {
  return [
    { id: "", name: "No milestone" },
    ...withCurrent(
      milestones.map(({ id, name }) => ({ id, name })),
      currentId === null ? null : { id: currentId, name: "Current milestone" },
    ),
  ];
}

/** A tracker as a parent option. */
export interface TrackerRef {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
}

export function trackerChoice(tracker: TrackerRef): Choice {
  return { id: tracker.id, name: `${tracker.identifier} · ${tracker.title}` };
}

/** None, then the project's trackers other than the issue itself, keeping the parent. */
export function parentChoices(
  trackers: readonly TrackerRef[],
  issueId: string | null,
  current: TrackerRef | null,
): Choice[] {
  return [
    { id: "", name: "None" },
    ...withCurrent(
      trackers.flatMap((tracker) =>
        tracker.id === issueId ? [] : [trackerChoice(tracker)],
      ),
      current ? trackerChoice(current) : null,
    ),
  ];
}

const estimatePoints: Readonly<Record<EstimateScale, readonly number[]>> = {
  notUsed: [],
  fibonacci: [1, 2, 3, 5, 8],
  exponential: [1, 2, 4, 8, 16],
  linear: [1, 2, 3, 4, 5],
  tShirt: [1, 2, 3, 5, 8],
};

const tShirtSizes = ["XS", "S", "M", "L", "XL"];

/** True when the project's issues take estimates. */
export function usesEstimates(scale: EstimateScale | null | undefined) {
  return scale !== null && scale !== undefined && scale !== "notUsed";
}

/** An estimate as its scale shows it: "M" on T-shirt sizes, else the points. */
export function estimateLabel(
  value: number,
  scale: EstimateScale | null | undefined,
) {
  if (scale === "tShirt") {
    const size = tShirtSizes[estimatePoints.tShirt.indexOf(value)];

    if (size !== undefined) return size;
  }

  return String(value);
}

/** No estimate, then the scale's points, keeping the issue's. */
export function estimateChoices(
  scale: EstimateScale | null | undefined,
  current: number | null,
): Choice[] {
  const points = scale ? estimatePoints[scale] : [];

  const choice = (point: number) => ({
    id: String(point),
    name: estimateLabel(point, scale),
  });

  return [
    { id: "", name: "No estimate" },
    ...withCurrent(
      points.map((point) => choice(point)),
      current === null ? null : choice(current),
    ),
  ];
}
