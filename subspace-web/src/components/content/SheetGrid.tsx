import { useVirtualizer } from "@tanstack/react-virtual";
import { cn } from "cn";
import { memo, useMemo, useRef } from "react";

import { ScrollRegion } from "@/components/patterns/ScrollRegion.tsx";

import type { CellAlign } from "@/lib/office/xlsx-styles.ts";
import type { SheetModel, SheetRow } from "@/lib/office/sheet-grid.ts";

export interface SheetGridProps {
  readonly name: string;
  readonly sheet: SheetModel;
}

const ALIGN: Readonly<Record<CellAlign, string>> = {
  left: "text-left",
  center: "text-center",
  right: "text-right",
};

/** The row-number column's width. */
const ROW_HEADER_WIDTH = 44;

/** Fixed height of a single spreadsheet row in CSS pixels (`h-[23px]`). */
const ROW_HEIGHT = 23;

/** Extra rows rendered above and below the viewport for smooth scrolling. */
const ROW_OVERSCAN = 12;

/** Fallback viewport size before layout measurement (e.g. first paint / JSDOM). */
const INITIAL_RECT = { width: 800, height: 600 } as const;

/** Fallback row count when the scroll container has zero measured height (e.g. JSDOM). */
const FALLBACK_WINDOW_ROWS =
  Math.ceil(INITIAL_RECT.height / ROW_HEIGHT) + ROW_OVERSCAN;

interface RowSpanBands {
  readonly starts: Int32Array;
  readonly ends: Int32Array;
}

/**
 * Partitions rows into contiguous bands closed under `rowSpan > 1` merges so
 * virtualising the visible window never splits a merged cell across a boundary.
 */
function buildRowSpanBands(rows: readonly SheetRow[]): RowSpanBands {
  const count = rows.length;
  const starts = new Int32Array(count);
  const ends = new Int32Array(count);

  let bandStart = 0;
  let bandEnd = 0;

  for (let i = 0; i < count; i++) {
    const row = rows[i];

    if (row !== undefined) {
      for (const cell of row.cells) {
        if (cell.rowSpan > 1) {
          bandEnd = Math.max(
            bandEnd,
            Math.min(count - 1, i + cell.rowSpan - 1),
          );
        }
      }
    }

    if (i === bandEnd) {
      for (let j = bandStart; j <= bandEnd; j++) {
        starts[j] = bandStart;
        ends[j] = bandEnd;
      }

      bandStart = i + 1;
      bandEnd = i + 1;
    }
  }

  return { starts, ends };
}

/**
 * A sheet as Excel lays it out: column letters and row numbers that stay
 * in view, approximate column widths, merged cells, alignment and bold.
 * Cell text is text, never markup.
 */
function SheetGridContent({ name, sheet }: SheetGridProps) {
  const scrollRef = useRef<HTMLElement>(null);
  const rowCount = sheet.rows.length;
  const columnCount = sheet.columns.length + 1;

  const bands = useMemo(() => buildRowSpanBands(sheet.rows), [sheet.rows]);

  // @tanstack/react-virtual returns imperative accessors that React Compiler cannot memoise.
  // oxlint-disable-next-line react/incompatible-library
  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    paddingStart: ROW_HEIGHT,
    overscan: ROW_OVERSCAN,
    initialRect: INITIAL_RECT,
  });

  const virtualItems = virtualizer.getVirtualItems();
  const firstVirtual = virtualItems[0];
  const lastVirtual = virtualItems.at(-1);

  const fallbackEnd =
    rowCount > 0 ? Math.min(rowCount - 1, FALLBACK_WINDOW_ROWS - 1) : -1;

  const rawStart = firstVirtual === undefined ? 0 : firstVirtual.index;
  const rawEnd = lastVirtual === undefined ? fallbackEnd : lastVirtual.index;

  const renderStart =
    rawEnd >= rawStart ? (bands.starts[rawStart] ?? rawStart) : 0;

  const renderEnd = rawEnd >= rawStart ? (bands.ends[rawEnd] ?? rawEnd) : -1;

  const visibleRows =
    renderEnd >= renderStart
      ? sheet.rows.slice(renderStart, renderEnd + 1)
      : [];

  const topPadding = renderStart * ROW_HEIGHT;

  const bottomPadding =
    renderEnd >= renderStart ? (rowCount - 1 - renderEnd) * ROW_HEIGHT : 0;

  return (
    <ScrollRegion
      ref={scrollRef}
      label={`${name} cells`}
      className="min-h-0 flex-1 overflow-auto bg-popover"
    >
      <table
        aria-rowcount={rowCount + 1}
        className="table-fixed border-separate border-spacing-0 text-[13px] text-foreground"
      >
        <colgroup>
          <col style={{ width: ROW_HEADER_WIDTH }} />
          {sheet.columns.map((column) => (
            <col key={column.label} style={{ width: column.width }} />
          ))}
        </colgroup>
        <thead>
          <tr aria-rowindex={1} className="h-[23px]">
            <th
              scope="col"
              className="sticky top-0 left-0 z-20 h-[23px] border-r border-b border-line bg-muted leading-[18px]"
            >
              <span className="sr-only">Row</span>
            </th>
            {sheet.columns.map((column) => (
              <th
                key={column.label}
                scope="col"
                className="sticky top-0 z-10 h-[23px] border-r border-b border-line bg-muted px-1 py-0.5 text-center text-xs leading-[18px] font-normal text-muted-foreground"
              >
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {topPadding > 0 ? (
            <tr aria-hidden="true">
              <td
                aria-hidden="true"
                colSpan={columnCount}
                style={{ height: topPadding }}
                className="border-0 p-0"
              />
            </tr>
          ) : null}
          {visibleRows.map((row) => (
            <tr
              key={row.number}
              aria-rowindex={row.number + 1}
              className="h-[23px]"
            >
              <th
                scope="row"
                className="sticky left-0 z-10 h-[23px] border-r border-b border-line bg-muted px-1 py-0.5 text-center text-xs leading-[18px] font-normal text-muted-foreground tabular-nums"
              >
                {row.number}
              </th>
              {row.cells.map((cell) => (
                <td
                  key={cell.column}
                  rowSpan={cell.rowSpan}
                  colSpan={cell.colSpan}
                  className={cn(
                    "h-[23px] overflow-hidden border-r border-b border-line px-1.5 py-0.5 leading-[18px] text-ellipsis whitespace-nowrap",
                    ALIGN[cell.align],
                    cell.bold && "font-semibold",
                  )}
                >
                  {cell.text}
                </td>
              ))}
            </tr>
          ))}
          {bottomPadding > 0 ? (
            <tr aria-hidden="true">
              <td
                aria-hidden="true"
                colSpan={columnCount}
                style={{ height: bottomPadding }}
                className="border-0 p-0"
              />
            </tr>
          ) : null}
        </tbody>
      </table>
    </ScrollRegion>
  );
}

/**
 * A sheet as Excel lays it out: column letters and row numbers that stay
 * in view, approximate column widths, merged cells, alignment and bold.
 * Cell text is text, never markup.
 */
export const SheetGrid = memo(SheetGridContent);
