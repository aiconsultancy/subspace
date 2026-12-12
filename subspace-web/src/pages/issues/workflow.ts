/**
 * A project's workflow states in the orders the pages need: work order for
 * the stepper and the State choices, list order for the state groups.
 */
import type {
  StateSummary,
  WorkflowState,
} from "@/integrations/issues/types.ts";
import type { StateType } from "@/lib/format/statuses.ts";

/** State types in the order work moves through them. */
export const workOrder: readonly StateType[] = [
  "triage",
  "backlog",
  "unstarted",
  "started",
  "completed",
  "canceled",
  "duplicate",
];

/** State types in the order lists show their groups: open work first, closed last. */
export const listOrder: readonly StateType[] = [
  "started",
  "unstarted",
  "backlog",
  "triage",
  "completed",
  "canceled",
  "duplicate",
];

/** Closed work: its list groups start folded. */
export function isClosedType(type: StateType) {
  return type === "completed" || type === "canceled" || type === "duplicate";
}

/** Done or cancelled: the row's title is muted. */
export function isDoneType(type: StateType) {
  return type === "completed" || type === "canceled";
}

/** Where a state type comes in an order; types the order does not list come last. */
export function stateRank(order: readonly StateType[], type: StateType) {
  const index = order.indexOf(type);

  return index === -1 ? order.length : index;
}

/** The workflow's states in work order: by type, then by position. */
export function inWorkOrder(states: readonly WorkflowState[]) {
  return states.toSorted(
    (a, b) =>
      stateRank(workOrder, a.type) - stateRank(workOrder, b.type) ||
      a.position - b.position,
  );
}

export type StepStatus = "past" | "current" | "later";

export interface Step {
  readonly id: string;
  readonly name: string;
  readonly status: StepStatus;
}

/**
 * The stepper's steps: the workflow in work order, with cancelled and
 * duplicate states only when the issue is in one. Without a workflow, the
 * current state alone.
 */
export function stepsFor(
  states: readonly WorkflowState[] | undefined,
  current: StateSummary,
): Step[] {
  const only: Step[] = [
    { id: current.id, name: current.name, status: "current" },
  ];

  if (states === undefined || states.length === 0) return only;

  const shown = inWorkOrder(states).filter(
    (state) =>
      state.id === current.id ||
      (state.type !== "canceled" && state.type !== "duplicate"),
  );

  const index = shown.findIndex((state) => state.id === current.id);

  if (index === -1) return only;

  return shown.map((state, position) => {
    let status: StepStatus = "later";

    if (position < index) status = "past";
    else if (position === index) status = "current";

    return { id: state.id, name: state.name, status };
  });
}

/** The workflow's default state: the one marked, else the first in work order. */
export function defaultState(states: readonly WorkflowState[]) {
  return states.find((state) => state.isDefault) ?? inWorkOrder(states)[0];
}
