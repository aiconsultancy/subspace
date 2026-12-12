import { IssueRow } from "@/pages/issues/components/list/IssueRow.tsx";

import { PreviewFloat } from "./PreviewFloat.tsx";
import { useIssuePreview } from "./use-issue-preview.ts";

import type { IssueRowModel } from "@/pages/issues/tree.ts";

/**
 * A list row that opens the issue's preview on hover or keyboard focus,
 * on a page that mounts the preview's guards.
 */
export function RowPreview({ row }: { readonly row: IssueRowModel }) {
  const owner = `row-${row.issue.id}`;
  const { mode, anchor, triggerRef, describedBy } = useIssuePreview(owner);

  return (
    <div ref={triggerRef}>
      <IssueRow row={row} describedBy={describedBy} />
      {mode === null ? null : (
        <PreviewFloat
          owner={owner}
          mode={mode}
          issue={row.issue}
          parent={row.parent ?? row.nestedUnder}
          anchor={anchor}
        />
      )}
    </div>
  );
}
