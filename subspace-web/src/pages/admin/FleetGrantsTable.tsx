import { cn } from "cn";
import { useEffect, useRef } from "react";

import { PersonChip } from "@/components/patterns/PersonChip.tsx";
import { ScrollRegion } from "@/components/patterns/ScrollRegion.tsx";
import { Button } from "@/components/ui/button.tsx";

import {
  actionCellClass,
  cellClass,
  emptyCellClass,
  headCellClass,
  lineCellClass,
  rowClass,
  scrollRegionClass,
} from "./styles.ts";

import type { ReactNode } from "react";

interface FleetGrantsTableProps {
  readonly rows: readonly string[];
  readonly nameOf: (subject: string) => string;
  readonly summaryOf: (subject: string) => string;
  /** The subject whose row is open, or an empty string. */
  readonly open: string;
  readonly busy: boolean;
  readonly onOpen: (subject: string) => void;
  /** What the open row shows in place of its summary. */
  readonly children: ReactNode;
}

/**
 * The region cuts off what passes its sides, so a stacked row leaves room for
 * a focus ring.
 */
const grantRowClass = `${rowClass} stacked:px-1.5 stacked:py-2.5`;

/** One row for each grant, which opens in place to change it. */
export function FleetGrantsTable({
  rows,
  nameOf,
  summaryOf,
  open,
  busy,
  onOpen,
  children,
}: FleetGrantsTableProps) {
  const region = useRef<HTMLElement>(null);
  const editor = useRef<HTMLElement>(null);
  const last = useRef({ open, busy });

  // Focus follows a row that opens, and stays in the table if one goes away.
  useEffect(() => {
    const before = last.current;
    last.current = { open, busy };

    if (before.open !== open) {
      if (open !== "") editor.current?.focus();
      else if (!rows.includes(before.open)) region.current?.focus();
    } else if (
      // Saving disables the button that was pressed, so it loses focus.
      before.busy &&
      !busy &&
      document.querySelector(":focus:not(:disabled)") === null
    )
      editor.current?.focus();
  }, [open, busy, rows]);

  return (
    <ScrollRegion
      ref={region}
      label="Current fleet grants"
      className={`${scrollRegionClass} @container/grants-table`}
    >
      <table className="w-full border-collapse text-left stacked:block">
        <thead className="stacked:sr-only">
          <tr>
            <th scope="col" className={`${headCellClass} w-1/4 min-w-48`}>
              Name
            </th>
            <th scope="col" className={headCellClass}>
              Access
            </th>
            <th scope="col" className={headCellClass}>
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody className="stacked:block">
          {rows.map((subject) => {
            const name = nameOf(subject);
            const editing = subject === open;

            return (
              <tr key={subject} className={grantRowClass}>
                <td className={cn(cellClass, editing && "align-top")}>
                  <PersonChip person={{ name }} />
                </td>
                <td className={lineCellClass}>
                  {editing ? (
                    <section
                      ref={editor}
                      aria-label={`Grant for ${name}`}
                      tabIndex={-1}
                      className="space-y-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
                    >
                      {children}
                    </section>
                  ) : (
                    summaryOf(subject)
                  )}
                </td>
                <td
                  // Close follows the editor, for the keyboard as on the screen.
                  className={
                    editing
                      ? cn(lineCellClass, "text-right align-top")
                      : actionCellClass
                  }
                >
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    aria-label={`${editing ? "Close the editor" : "Change the grant"} for ${name}`}
                    onClick={() => {
                      onOpen(editing ? "" : subject);
                    }}
                  >
                    {editing ? "Close" : "Change"}
                  </Button>
                </td>
              </tr>
            );
          })}
          {rows.length === 0 ? (
            <tr className="stacked:block">
              <td colSpan={3} className={emptyCellClass}>
                This fleet has no grants.
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </ScrollRegion>
  );
}
