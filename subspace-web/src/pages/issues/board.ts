/**
 * Turns a project's issue list into a board: one column per workflow state
 * the view shows, in the workflow's order, with the issues in the list's
 * own order. Cancelled and duplicate states fold into a Closed strip until
 * the person shows them as columns. Which issues may move where follows the
 * API's rules.
 */
import { issueViews } from "./query.ts";
import { parentRefOf, visibleRows } from "./tree.ts";
import { stateRank, workOrder } from "./workflow.ts";

import type { IssueView } from "./query.ts";
import type { ParentRef } from "./tree.ts";
import type {
  IssueSummary,
  StateSummary,
  WorkflowState,
} from "@/integrations/issues/types.ts";
import type { StateType } from "@/lib/format/statuses.ts";

export interface BoardCardModel {
  readonly issue: IssueSummary;
  /** A sub-issue's parent, while sub-issues are shown. */
  readonly parent: ParentRef | null;
}

export interface BoardColumnModel {
  readonly state: StateSummary;
  readonly cards: readonly BoardCardModel[];
  /**
   * New work may start here: a state of the project's workflow (not one
   * only an issue names), and not cancelled or duplicate.
   */
  readonly creatable: boolean;
}

export interface ClosedCount {
  readonly state: StateSummary;
  readonly count: number;
}

export interface BoardModel {
  readonly columns: readonly BoardColumnModel[];
  /**
   * The cancelled and duplicate states, with their counts, for the Closed
   * strip; empty when the view shows no closed work.
   */
  readonly closed: readonly ClosedCount[];
  /** Cards on the board's columns. */
  readonly shown: number;
  /** Cards in the view, the Closed strip's folded ones included. */
  readonly matches: number;
  /** Rows left out because sub-issues are hidden. */
  readonly hiddenCount: number;
}

export interface BoardOptions {
  readonly view: IssueView;
  readonly showSubIssues: boolean;
  /** Show cancelled and duplicate states as columns. */
  readonly showClosed: boolean;
  /** The project's workflow; without it the columns come from the issues. */
  readonly states?: readonly WorkflowState[] | undefined;
  /** Parents that may not be in the list (the trackers read for the list). */
  readonly parents?: ReadonlyMap<string, ParentRef> | undefined;
}

/** Folded into the Closed strip until shown. */
export function isFoldedType(type: StateType) {
  return type === "canceled" || type === "duplicate";
}

function shownInView(view: IssueView, type: StateType) {
  const { stateTypes } = issueViews[view];

  return stateTypes.length === 0 || stateTypes.includes(type);
}

/**
 * Every state a column could show: the workflow's, by position, then any
 * state an issue is in that the workflow does not list (a workflow read
 * before a change, or not read at all), in work order.
 */
function allStates(
  items: readonly IssueSummary[],
  workflow: readonly WorkflowState[],
): StateSummary[] {
  const known: StateSummary[] = workflow
    .toSorted((a, b) => a.position - b.position)
    .map(({ id, name, type }) => ({ id, name, type }));

  const ids = new Set(known.map((state) => state.id));
  const extra = new Map<string, StateSummary>();

  for (const { state } of items)
    if (!ids.has(state.id) && !extra.has(state.id)) extra.set(state.id, state);

  return [
    ...known,
    ...[...extra.values()].toSorted(
      (a, b) => stateRank(workOrder, a.type) - stateRank(workOrder, b.type),
    ),
  ];
}

/** Groups `items` (already the list's order) into the board's columns. */
export function buildBoard(
  items: readonly IssueSummary[],
  options: BoardOptions,
): BoardModel {
  const { visible, hiddenCount } = visibleRows(items, options.showSubIssues);
  const byId = new Map(items.map((issue) => [issue.id, issue]));
  const cards = new Map<string, BoardCardModel[]>();

  for (const issue of visible) {
    const list = cards.get(issue.state.id) ?? [];

    list.push({
      issue,
      parent: options.showSubIssues
        ? parentRefOf(issue, byId, options.parents)
        : null,
    });
    cards.set(issue.state.id, list);
  }

  const inView = allStates(visible, options.states ?? []).filter((state) =>
    shownInView(options.view, state.type),
  );

  const workflowIds = new Set(options.states?.map((state) => state.id));

  const columns = inView
    .filter((state) => options.showClosed || !isFoldedType(state.type))
    .map((state) => ({
      state,
      cards: cards.get(state.id) ?? [],
      creatable: workflowIds.has(state.id) && !isFoldedType(state.type),
    }));

  return {
    columns,
    closed: inView
      .filter((state) => isFoldedType(state.type))
      .map((state) => ({ state, count: cards.get(state.id)?.length ?? 0 })),
    shown: columns.reduce((sum, column) => sum + column.cards.length, 0),
    matches: inView.reduce(
      (sum, state) => sum + (cards.get(state.id)?.length ?? 0),
      0,
    ),
    hiddenCount,
  };
}

/**
 * True when the issue may be moved: not a tracker (its state follows its
 * sub-issues), not archived, and not a duplicate (reopening one also
 * unlinks it, which belongs on the issue page).
 */
export function canMoveIssue(issue: IssueSummary) {
  return (
    issue.type !== "tracker" &&
    issue.archivedAt === null &&
    issue.state.type !== "duplicate"
  );
}

/**
 * True when the issue may move into the state: another state, and not a
 * duplicate state (the API marks a duplicate by linking it, not by state).
 */
export function canMoveTo(issue: IssueSummary, state: StateSummary) {
  return (
    canMoveIssue(issue) &&
    state.id !== issue.state.id &&
    state.type !== "duplicate"
  );
}

/** The states a card's Move to… menu offers, in the workflow's order. */
export function moveTargets(
  issue: IssueSummary,
  states: readonly WorkflowState[],
): StateSummary[] {
  return allStates([issue], states).filter((state) => canMoveTo(issue, state));
}
