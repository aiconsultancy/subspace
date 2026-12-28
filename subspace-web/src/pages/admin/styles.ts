/** Class lists the administration pages share. */

/*
 * The tables. Where a region is too narrow for the columns, each row stacks:
 * the name and its action, then a line for each other cell. Long values wrap.
 * A column's least width goes on its heading, which keeps most words whole and
 * does not count once the rows stack.
 */

/** A table's `ScrollRegion`; add its container's name (see `stacked:`). */
export const scrollRegionClass = "relative overflow-x-auto rounded-b-lg";

/** A table's header cell: small, upper case and muted. */
export const headCellClass =
  "px-3 py-2 text-left text-[11px] pointer-coarse:text-xs font-semibold tracking-wider whitespace-nowrap text-muted-foreground uppercase";

/**
 * A table's row; add its padding when stacked. The action wraps at half the
 * row, so that asking "Remove <person>?" leaves the person some room.
 */
export const rowClass =
  "stacked:grid stacked:grid-cols-[minmax(0,1fr)_fit-content(50%)] stacked:items-center stacked:gap-x-3 stacked:gap-y-1.5 stacked:border-t stacked:border-line";

/** A body cell. */
export const cellClass =
  "border-t border-line px-3 py-2.5 align-middle wrap-anywhere stacked:border-t-0 stacked:p-0";

/** A body cell with a line of its own in a stacked row. */
export const lineCellClass = `${cellClass} stacked:col-span-full`;

/** The only cell of a table without rows. It keeps its border and padding. */
export const emptyCellClass = "border-t border-line px-3 py-2.5 stacked:block";

/** The last cell: beside the name in a stacked row. */
export const actionCellClass = `${cellClass} text-right stacked:col-start-2 stacked:row-start-1`;

/** A pill for a role: "Platform launch · Viewer". */
export const pillClass =
  "inline-block rounded-xl border border-line bg-muted px-2 py-0.5 text-xs text-foreground dark:bg-accent";

/** A small muted note beside a value. */
export const noteClass = "text-xs text-muted-foreground";
