import { PreviewFloat } from "./PreviewFloat.tsx";
import { useIssuePreview } from "./use-issue-preview.ts";

import type { ReactNode } from "react";
import type { IssueRowModel } from "@/pages/issues/tree.ts";

export interface RowPreviewProps {
  readonly row: IssueRowModel;
  /** The row, given the id its link is described by while the preview is open. */
  readonly children: (describedBy: string | undefined) => ReactNode;
}

/** A list row that opens the issue's preview on hover or keyboard focus. */
export function RowPreview({ row, children }: RowPreviewProps) {
  const {
    mode,
    anchor,
    setAnchor,
    describedBy,
    handlePointerEnter,
    handlePointerLeave,
    handlePointerDown,
    handleFocus,
    handleBlur,
  } = useIssuePreview(`row-${row.issue.id}`);

  return (
    <div
      ref={setAnchor}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onPointerDown={handlePointerDown}
      onFocus={handleFocus}
      onBlur={handleBlur}
    >
      {children(describedBy)}
      {mode === null ? null : (
        <PreviewFloat
          owner={`row-${row.issue.id}`}
          mode={mode}
          issue={row.issue}
          parent={row.parent ?? row.nestedUnder}
          anchor={anchor}
        />
      )}
    </div>
  );
}
