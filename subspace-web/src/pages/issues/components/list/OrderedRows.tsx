import { Fragment } from "react";

import { OrderButtons } from "./OrderButtons.tsx";
import type { IssueOrder } from "./use-issue-order.tsx";
import type { ReactNode } from "react";
import type { IssueRowModel } from "@/pages/issues/tree.ts";

interface OrderedRowsProps {
  readonly rows: readonly IssueRowModel[];
  readonly order: IssueOrder;
  readonly children: (row: IssueRowModel) => ReactNode;
}

/** Move a visible root past its neighbour. Nested rows travel with their parent. */
export function OrderedRows({ rows, order, children }: OrderedRowsProps) {
  const roots = rows.filter((row) => row.depth === 0);
  const positions = new Map(roots.map((row, index) => [row.issue.id, index]));

  const canMove = ({ issue }: IssueRowModel) =>
    issue.archivedAt === null && order?.editable.has(issue.projectKey);

  if (!order || roots.length < 2 || !roots.some((row) => canMove(row)))
    return rows.map((row) => (
      <Fragment key={row.issue.id}>{children(row)}</Fragment>
    ));

  const { scope, mutation } = order;

  return rows.map((row) => {
    const { issue } = row;
    const index = positions.get(issue.id);

    return (
      <div className="grid grid-cols-[minmax(0,1fr)_4.5rem]" key={issue.id}>
        {children(row)}
        <div
          className={
            index === undefined
              ? "border-t border-line bg-select/25"
              : "flex items-center border-t border-line"
          }
        >
          {index !== undefined && canMove(row) ? (
            <OrderButtons
              issue={issue}
              previous={roots[index - 1]?.issue}
              next={roots[index + 1]?.issue}
              pending={mutation.isPending}
              onMove={(anchor, direction, button) => {
                mutation.mutate(
                  { issue, anchor, direction, scope },
                  {
                    onSettled: () => {
                      if (
                        document.activeElement === document.body &&
                        button.isConnected
                      )
                        button.focus();
                    },
                  },
                );
              }}
            />
          ) : null}
        </div>
      </div>
    );
  });
}
