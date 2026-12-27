import { cn } from "cn";
import { useEffect, useRef } from "react";

import { PersonChip } from "@/components/patterns/PersonChip.tsx";
import { ScrollRegion } from "@/components/patterns/ScrollRegion.tsx";
import { Button } from "@/components/ui/button.tsx";

import { cellClass, headCellClass, scrollRegionClass } from "./styles.ts";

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
 * In a narrow region a row stacks: the name and its button, then the access.
 * The region cuts off what passes its sides, so the row leaves room for a
 * focus ring.
 */
const rowClass =
  "@max-grants-table:grid @max-grants-table:px-1.5 @max-grants-table:grid-cols-[minmax(0,1fr)_auto] @max-grants-table:items-center @max-grants-table:gap-x-3 @max-grants-table:gap-y-1.5 @max-grants-table:border-t @max-grants-table:border-line @max-grants-table:py-2.5";

const stackedCellClass = `${cellClass} @max-grants-table:border-t-0 @max-grants-table:p-0`;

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
      className={scrollRegionClass}
    >
      <table className="w-full border-collapse text-left @max-grants-table:block">
        <thead className="@max-grants-table:sr-only">
          <tr>
            <th
              scope="col"
              className={`${headCellClass} w-1/4 @grants-table:min-w-48`}
            >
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
        <tbody className="@max-grants-table:block">
          {rows.map((subject) => {
            const name = nameOf(subject);
            const editing = subject === open;

            return (
              <tr key={subject} className={rowClass}>
                <td className={cn(stackedCellClass, editing && "align-top")}>
                  <PersonChip person={{ name }} wrap />
                </td>
                <td
                  className={`${stackedCellClass} @max-grants-table:col-span-full`}
                >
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
                  className={cn(
                    stackedCellClass,
                    "text-right",
                    // Close follows the editor, for the keyboard as on the screen.
                    editing
                      ? "align-top @max-grants-table:col-span-full"
                      : "@max-grants-table:col-start-2 @max-grants-table:row-start-1",
                  )}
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
            <tr className="@max-grants-table:block">
              <td
                colSpan={3}
                className={`${cellClass} @max-grants-table:block`}
              >
                This fleet has no grants.
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </ScrollRegion>
  );
}
