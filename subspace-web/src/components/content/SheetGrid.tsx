import { cn } from "cn";

import type { CellAlign } from "@/lib/office/xlsx-styles.ts";
import type { SheetModel } from "@/lib/office/sheet-grid.ts";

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

/**
 * A sheet as Excel lays it out: column letters and row numbers that stay
 * in view, approximate column widths, merged cells, alignment and bold.
 * Cell text is text, never markup.
 */
export function SheetGrid({ name, sheet }: SheetGridProps) {
  return (
    <section
      aria-label={`${name} cells`}
      // A scrolling grid: focusable so the keyboard can scroll it.
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      className="min-h-0 flex-1 overflow-auto bg-popover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
    >
      <table className="table-fixed border-separate border-spacing-0 text-[13px] text-foreground">
        <colgroup>
          <col style={{ width: ROW_HEADER_WIDTH }} />
          {sheet.columns.map((column) => (
            <col key={column.label} style={{ width: column.width }} />
          ))}
        </colgroup>
        <thead>
          <tr>
            <th
              scope="col"
              className="sticky top-0 left-0 z-20 border-r border-b border-line bg-muted"
            >
              <span className="sr-only">Row</span>
            </th>
            {sheet.columns.map((column) => (
              <th
                key={column.label}
                scope="col"
                className="sticky top-0 z-10 border-r border-b border-line bg-muted px-1 py-0.5 text-center text-xs font-normal text-muted-foreground"
              >
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sheet.rows.map((row) => (
            <tr key={row.number}>
              <th
                scope="row"
                className="sticky left-0 z-10 border-r border-b border-line bg-muted px-1 text-center text-xs font-normal text-muted-foreground tabular-nums"
              >
                {row.number}
              </th>
              {row.cells.map((cell) => (
                <td
                  key={cell.column}
                  rowSpan={cell.rowSpan}
                  colSpan={cell.colSpan}
                  className={cn(
                    "h-[23px] overflow-hidden border-r border-b border-line px-1.5 py-0.5 text-ellipsis whitespace-nowrap",
                    ALIGN[cell.align],
                    cell.bold && "font-semibold",
                  )}
                >
                  {cell.text}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
