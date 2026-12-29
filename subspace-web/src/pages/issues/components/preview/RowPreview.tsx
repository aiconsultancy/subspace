import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";
import { IssueRow } from "@/pages/issues/components/list/IssueRow.tsx";

import { PreviewFloat } from "./PreviewFloat.tsx";
import { useIssuePreview } from "./use-issue-preview.ts";

import type { IssueRowModel } from "@/pages/issues/tree.ts";

/**
 * A list row that opens the issue's preview on hover or keyboard focus,
 * on a page that mounts the preview's guards.
 */
export function RowPreview({
  row,
  onToggleTracker,
}: {
  readonly row: IssueRowModel;
  readonly onToggleTracker?: ((id: string, shown: boolean) => void) | undefined;
}) {
  const owner = `row-${row.issue.id}`;
  const { mode, anchor, triggerRef, describedBy } = useIssuePreview(owner);

  const { expanded, issue } = row;

  return (
    <div
      ref={triggerRef}
      className={
        onToggleTracker && expanded !== undefined
          ? "@container relative"
          : undefined
      }
    >
      {onToggleTracker && expanded !== undefined ? (
        <Button
          // Beside the state icon, also where the row's details wrap. It stays
          // small there, and takes a finger around it.
          className="absolute top-[calc(50%-0.875rem)] left-1 z-1 min-h-0 min-w-0 narrow-row:top-2 pointer-coarse:after:absolute pointer-coarse:after:-inset-3"
          variant="ghost"
          size="icon-xs"
          aria-label={`Sub-issues for ${issue.identifier}`}
          aria-expanded={expanded}
          onClick={() => {
            onToggleTracker(issue.id, !expanded);
          }}
        >
          <Icon name={expanded ? "chevronDown" : "chevronRight"} />
        </Button>
      ) : null}
      <IssueRow
        row={row}
        describedBy={describedBy}
        indentForExpansion={onToggleTracker !== undefined}
      />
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
