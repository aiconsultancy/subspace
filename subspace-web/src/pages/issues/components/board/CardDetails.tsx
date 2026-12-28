import { DateText } from "@/components/patterns/DateText.tsx";
import { OwnerAssignee } from "@/components/patterns/OwnerAssignee.tsx";
import { Priority } from "@/components/patterns/Priority.tsx";
import { ProgressBar } from "@/components/patterns/ProgressBar.tsx";
import { chipPerson } from "@/pages/issues/components/people.ts";
import { ParentMarker } from "@/pages/issues/components/list/ParentMarker.tsx";
import { RowLabels } from "@/pages/issues/components/list/RowLabels.tsx";

import type { BoardCardModel } from "@/pages/issues/board.ts";

/**
 * A card's details under its title, from the list row's pieces: parent,
 * progress, labels, then priority, owner and assignee, and the last change.
 */
export function CardDetails({ card }: { readonly card: BoardCardModel }) {
  const { issue, parent } = card;

  return (
    <>
      {parent ? <ParentMarker parent={parent} /> : null}
      {issue.progress ? (
        <ProgressBar
          done={issue.progress.done}
          total={issue.progress.total}
          label="Sub-issues done"
        />
      ) : null}
      {issue.labels.length > 0 ? (
        <span className="flex min-w-0 flex-wrap items-center gap-1">
          <RowLabels byWindow labels={issue.labels} />
        </span>
      ) : null}
      <div className="flex items-center gap-2">
        <Priority priority={issue.priority} />
        <span className="ml-auto flex items-center gap-2">
          <OwnerAssignee
            owner={chipPerson(issue.owner)}
            assignee={chipPerson(issue.assignee)}
          />
          <span className="text-xs text-muted-foreground">
            <DateText value={issue.updatedAt} format="short" />
          </span>
        </span>
      </div>
    </>
  );
}
