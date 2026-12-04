import { Priority } from "@/components/patterns/Priority.tsx";
import { ProgressBar } from "@/components/patterns/ProgressBar.tsx";

import { ParentMarker } from "./ParentMarker.tsx";
import { RowLabels } from "./RowLabels.tsx";

import type { IssueRowModel } from "@/integrations/issues/tree.ts";
import type { IssueSummary } from "@/integrations/issues/types.ts";

/** "<assignee>[ · agent] · for <owner>", for narrow and touch screens. */
function whoText(issue: IssueSummary) {
  const owner = issue.owner ? ` · for ${issue.owner.displayName}` : "";

  if (!issue.assignee) return `Unassigned${owner}`;

  const agent = issue.assignee.kind === "agent" ? " · agent" : "";

  return `${issue.assignee.displayName}${agent}${owner}`;
}

/** A row's details: parent marker, progress, labels, priority, who. */
export function RowMeta({ row }: { readonly row: IssueRowModel }) {
  const { issue } = row;

  return (
    <span className="flex flex-wrap items-center justify-end gap-2 [grid-area:meta] max-[760px]:justify-start">
      {row.parent ? <ParentMarker parent={row.parent} /> : null}
      {issue.progress ? (
        <ProgressBar
          done={issue.progress.done}
          total={issue.progress.total}
          label="Sub-issues done"
        />
      ) : null}
      <RowLabels labels={issue.labels} />
      <Priority priority={issue.priority} />
      <span
        aria-hidden="true"
        className="hidden text-xs text-muted-foreground pointer-coarse:inline max-[760px]:inline"
      >
        {whoText(issue)}
      </span>
    </span>
  );
}
