import { FoldingGroup } from "@/components/patterns/FoldingGroup.tsx";
import { RowPreview } from "@/pages/issues/components/preview/RowPreview.tsx";

import type { IssueGroupModel } from "@/pages/issues/tree.ts";

/**
 * One state's rows in a bordered, folding section; closed groups start
 * folded. On a page that mounts the preview's guards, each row opens the
 * issue's preview.
 */
export function IssueGroup({
  group,
  onToggleTracker,
}: {
  readonly group: IssueGroupModel;
  readonly onToggleTracker: (id: string, shown: boolean) => void;
}) {
  const hasExpansion = group.rows.some((row) => row.expanded !== undefined);

  return (
    <FoldingGroup
      initiallyOpen={!group.folded}
      label={
        <>
          {group.name}
          <span className="font-normal text-muted-foreground tabular-nums">
            {group.count}
          </span>
        </>
      }
    >
      <div className="overflow-x-auto">
        {group.rows.map((row) => (
          <RowPreview
            key={row.issue.id}
            row={row}
            onToggleTracker={hasExpansion ? onToggleTracker : undefined}
          />
        ))}
      </div>
    </FoldingGroup>
  );
}
