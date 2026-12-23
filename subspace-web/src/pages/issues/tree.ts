/**
 * Turns an issue list into folding state groups with nested sub-issues, as
 * Subspace Desktop draws them:
 *
 * - groups by workflow state (one project) or by state type (several), open
 *   work first and the closed groups last, usually folded;
 * - while sub-issues are shown, a sub-issue whose parent is in the list sits
 *   under it (any depth, the indent capped), keeping its own state; one whose
 *   parent is not in the list stays in its own group and names its parent;
 * - a parent in a folded group does not take open sub-issues with it: they
 *   start their own branch in their own group;
 * - a group's count counts its top-level rows only;
 * - while sub-issues are hidden, rows with a parent are left out and counted.
 */
import { stateTypeLabel } from "@/lib/format/statuses.ts";

import { isClosedType, isDoneType, listOrder, stateRank } from "./workflow.ts";

import type {
  IssueSummary,
  WorkflowState,
} from "@/integrations/issues/types.ts";
import type { StateType } from "@/lib/format/statuses.ts";

/** The deepest indent; deeper rows stay at this level. */
export const maxIndent = 4;

/** A parent issue as a row names it. */
export interface ParentRef {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
}

/** A connector piece drawn left of a nested row at a level (1 is the first indent). */
export interface TreeMark {
  readonly kind: "rail" | "tee" | "elbow";
  readonly level: number;
}

export interface IssueRowModel {
  readonly issue: IssueSummary;
  /** 0 for a top-level row. */
  readonly depth: number;
  readonly marks: readonly TreeMark[];
  /** Nested rows follow directly: draw a short stem down from the state icon. */
  readonly stem: boolean;
  /** Whether this tracker shows its children, when it has rows to expand. */
  readonly expanded?: boolean;
  /** The row this one is nested under. */
  readonly nestedUnder: ParentRef | null;
  /** The parent of a sub-issue shown on its own, for the parent marker. */
  readonly parent: ParentRef | null;
  /** Done or cancelled: the title is muted. */
  readonly done: boolean;
}

export interface IssueGroupModel {
  /** The workflow state's id, or the state type. */
  readonly key: string;
  readonly name: string;
  readonly stateType: StateType;
  /** Whether the group starts folded. */
  readonly folded: boolean;
  /** Top-level rows only. */
  readonly count: number;
  readonly rows: readonly IssueRowModel[];
}

export interface IssueListModel {
  readonly groups: readonly IssueGroupModel[];
  /** Rows left out because sub-issues are hidden. */
  readonly hiddenCount: number;
}

export interface TreeOptions {
  readonly showSubIssues: boolean;
  readonly manual?: boolean;
  /** Overrides the shared preference for individual trackers. */
  readonly trackerExpansion?: ReadonlyMap<string, boolean> | undefined;
  /** Trackers keep their visible children together in the parent's group. */
  readonly keepChildrenWithParents?: boolean | undefined;
  /** "state" for one project's workflow states, "stateType" across projects. */
  readonly groupBy: "state" | "stateType";
  /** Overrides the default of folding closed groups. */
  readonly isInitiallyFolded?: ((type: StateType) => boolean) | undefined;
  /** The project's workflow, to order state groups by position. */
  readonly states?: readonly WorkflowState[] | undefined;
  /** Parents that may not be in the list (the trackers read for the list). */
  readonly parents?: ReadonlyMap<string, ParentRef> | undefined;
}

interface Group {
  readonly key: string;
  readonly name: string;
  readonly stateType: StateType;
  readonly rank: number;
  readonly position: number;
  readonly firstSeen: number;
  readonly items: IssueSummary[];
}

/** One row of the flattened groups, with the group it belongs to. */
interface Entry {
  readonly index: number;
  readonly group: number;
  readonly issue: IssueSummary;
}

interface Placement {
  readonly issue: IssueSummary;
  readonly depth: number;
  /** Per level from 1: whether a rail continues there below this row. */
  readonly guides: readonly boolean[];
  readonly under: IssueSummary | null;
}

function groupRows(items: readonly IssueSummary[], options: TreeOptions) {
  const positions = new Map(
    (options.states ?? []).map((state) => [state.id, state.position]),
  );

  const groups = new Map<string, Group>();
  const byState = options.groupBy === "state";

  for (const [index, issue] of items.entries()) {
    const key = byState ? issue.state.id : issue.state.type;
    let group = groups.get(key);

    if (!group) {
      group = {
        key,
        name: byState ? issue.state.name : stateTypeLabel(issue.state.type),
        stateType: issue.state.type,
        rank: stateRank(listOrder, issue.state.type),
        position: byState
          ? (positions.get(issue.state.id) ?? Number.MAX_SAFE_INTEGER)
          : 0,
        firstSeen: index,
        items: [],
      };
      groups.set(key, group);
    }

    group.items.push(issue);
  }

  return [...groups.values()].toSorted(
    (a, b) =>
      a.rank - b.rank || a.position - b.position || a.firstSeen - b.firstSeen,
  );
}

/** Children by parent id, linking only rows that are in the list. */
function childrenOf(entries: readonly Entry[]) {
  const ids = new Set(entries.map((entry) => entry.issue.id));
  const children = new Map<string, Entry[]>();

  for (const entry of entries) {
    const { parentId, id } = entry.issue;

    if (parentId !== null && parentId !== id && ids.has(parentId)) {
      const list = children.get(parentId) ?? [];

      list.push(entry);
      children.set(parentId, list);
    }
  }

  return children;
}

/** The connector pieces for a row at `depth` with these guides. */
export function treeMarks(depth: number, guides: readonly boolean[]) {
  const marks: TreeMark[] = [];

  if (depth <= 0) return marks;

  for (let level = 1; level < depth; level++)
    if (guides[level - 1] === true) marks.push({ kind: "rail", level });

  if (guides[depth - 1] === true)
    marks.push({ kind: "rail", level: depth }, { kind: "tee", level: depth });
  else marks.push({ kind: "elbow", level: depth });

  return marks;
}

interface Layout {
  /** The rows drawn in each entry's branch, by entry index. */
  readonly branches: Placement[][];
  /** Per group, how many of its rows are drawn nested under another. */
  readonly nested: number[];
}

interface Visit {
  readonly entry: Entry;
  readonly anchor: Entry;
  readonly depth: number;
  readonly guides: readonly boolean[];
  readonly under: IssueSummary | null;
}

function layOut(
  entries: readonly Entry[],
  children: ReadonlyMap<string, readonly Entry[]>,
  folded: readonly boolean[],
  keepChildrenWithParents: boolean,
): Layout {
  const branches: Placement[][] = entries.map(() => []);
  const nested = folded.map(() => 0);
  const placed = new Set<string>();

  const childIds = new Set(
    [...children.values()].flat().map((entry) => entry.issue.id),
  );

  function walk(root: Entry) {
    const stack: Visit[] = [
      { entry: root, anchor: root, depth: 0, guides: [], under: null },
    ];

    for (let visit = stack.pop(); visit !== undefined; visit = stack.pop()) {
      const { entry } = visit;

      if (placed.has(entry.issue.id)) continue;

      placed.add(entry.issue.id);

      // An open row under a folded parent starts again in its own group.
      const restart =
        !keepChildrenWithParents &&
        folded[visit.anchor.group] === true &&
        folded[entry.group] !== true;

      const here: Visit = restart
        ? { entry, anchor: entry, depth: 0, guides: [], under: null }
        : visit;

      if (here.depth > 0) nested[entry.group] = (nested[entry.group] ?? 0) + 1;

      branches[here.anchor.index]?.push({
        issue: entry.issue,
        depth: here.depth,
        guides: here.guides,
        under: here.under,
      });

      const kids = children.get(entry.issue.id) ?? [];
      const depth = Math.min(here.depth + 1, maxIndent);
      const inherited = here.guides.slice(0, depth - 1);

      for (let index = kids.length - 1; index >= 0; index--) {
        const kid = kids[index];

        if (kid === undefined) continue;

        const guides = [...inherited];

        guides[depth - 1] = index < kids.length - 1;

        stack.push({
          entry: kid,
          anchor: here.anchor,
          depth,
          guides,
          under: entry.issue,
        });
      }
    }
  }

  for (const entry of entries) if (!childIds.has(entry.issue.id)) walk(entry);

  // A parent cycle leaves rows unplaced; start them anew so every row shows.
  for (const entry of entries) if (!placed.has(entry.issue.id)) walk(entry);

  return { branches, nested };
}

function refOf(issue: IssueSummary): ParentRef {
  return { id: issue.id, identifier: issue.identifier, title: issue.title };
}

/**
 * The rows a list or board shows: every row while sub-issues are shown,
 * else the top-level ones, with how many were left out.
 */
export function visibleRows(
  items: readonly IssueSummary[],
  showSubIssues: boolean,
  trackerExpansion?: ReadonlyMap<string, boolean>,
) {
  if (showSubIssues && trackerExpansion === undefined)
    return { visible: items, hiddenCount: 0 };

  let hiddenCount = 0;

  const visible = items.filter(({ parentId }) => {
    if (parentId === null) return true;

    const overridden = trackerExpansion?.get(parentId);

    if (overridden === undefined && !showSubIssues) hiddenCount++;

    return overridden ?? showSubIssues;
  });

  return { visible, hiddenCount };
}

/**
 * A sub-issue's parent as a row or card names it: from the list, else
 * from the trackers read for it; null for a top-level issue.
 */
export function parentRefOf(
  issue: IssueSummary,
  byId: ReadonlyMap<string, IssueSummary>,
  parents: ReadonlyMap<string, ParentRef> | undefined,
): ParentRef | null {
  if (issue.parentId === null) return null;

  const listed = byId.get(issue.parentId);

  return listed ? refOf(listed) : (parents?.get(issue.parentId) ?? null);
}

function rowOf(
  placement: Placement,
  stem: boolean,
  options: TreeOptions,
  byId: ReadonlyMap<string, IssueSummary>,
  parentsWithChildren: ReadonlySet<string | null>,
): IssueRowModel {
  const { issue, depth, guides, under } = placement;

  const parent = depth === 0 ? parentRefOf(issue, byId, options.parents) : null;

  return {
    issue,
    depth,
    marks: treeMarks(depth, guides),
    stem,
    ...(parentsWithChildren.has(issue.id) &&
      options.trackerExpansion !== undefined && {
        expanded:
          options.trackerExpansion.get(issue.id) ?? options.showSubIssues,
      }),
    nestedUnder: under ? refOf(under) : null,
    parent,
    done: isDoneType(issue.state.type),
  };
}

/** Groups and nests `items` for an issue list. */
export function buildIssueList(
  items: readonly IssueSummary[],
  options: TreeOptions,
): IssueListModel {
  const { visible, hiddenCount } = visibleRows(
    items,
    options.showSubIssues,
    options.trackerExpansion,
  );

  const parentsWithChildren = new Set(items.map(({ parentId }) => parentId));
  const groups = groupRows(visible, options);

  const { isInitiallyFolded = isClosedType } = options;
  const folded = groups.map(({ stateType }) => isInitiallyFolded(stateType));

  const entries: Entry[] = groups.flatMap((group, groupIndex) =>
    group.items.map((issue) => ({ index: 0, group: groupIndex, issue })),
  );

  const indexed = entries.map((entry, index) => ({ ...entry, index }));
  const children = childrenOf(indexed);

  // Nested rows have their own order, independent of the project ranks.
  if (options.manual)
    for (const siblings of children.values())
      siblings.sort(
        (a, b) => (a.issue.subIssueRank ?? 0) - (b.issue.subIssueRank ?? 0),
      );

  const layout = layOut(
    indexed,
    children,
    folded,
    options.keepChildrenWithParents ?? false,
  );

  const byId = new Map(items.map((issue) => [issue.id, issue]));
  const rows: IssueRowModel[][] = groups.map(() => []);

  for (const entry of indexed) {
    const branch = layout.branches[entry.index] ?? [];

    for (const [position, placement] of branch.entries()) {
      const next = branch[position + 1];

      rows[entry.group]?.push(
        rowOf(
          placement,
          next !== undefined && next.depth > placement.depth,
          options,
          byId,
          parentsWithChildren,
        ),
      );
    }
  }

  return {
    groups: groups
      .map((group, index) => ({
        key: group.key,
        name: group.name,
        stateType: group.stateType,
        folded: folded[index] === true,
        count: group.items.length - (layout.nested[index] ?? 0),
        rows: rows[index] ?? [],
      }))
      .filter((group) => group.count > 0),
    hiddenCount,
  };
}

/** A plain row with no nesting, for sub-issues and relations. */
export function flatRow(issue: IssueSummary): IssueRowModel {
  return {
    issue,
    depth: 0,
    marks: [],
    stem: false,
    nestedUnder: null,
    parent: null,
    done: isDoneType(issue.state.type),
  };
}
