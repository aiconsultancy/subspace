import { memo } from "react";

import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";

import { HiddenNote } from "./HiddenNote.tsx";
import { useIssueOrder } from "./use-issue-order.ts";
import { OrderNotice } from "./OrderNotice.tsx";
import { IssueGroup } from "./IssueGroup.tsx";

import type { useIssueListView } from "@/pages/issues/use-issue-list.ts";

export interface IssueListProps extends Pick<
  ReturnType<typeof useIssueListView>,
  "manualProject" | "model" | "error" | "refreshFailed"
> {
  /** What failed, for the problem state ("list", "project"). */
  readonly what: string;
  readonly loadingLabel: string;
  readonly skeletonRows: number;
  /** The empty state's text when nothing is filtered. */
  readonly emptyText: string;
  /** A search or filter narrows the list. */
  readonly filtered: boolean;
  readonly onShowSubIssues: () => void;
  readonly onToggleTracker: (id: string, shown: boolean) => void;
  readonly trackersOnly?: boolean | undefined;
  readonly onRetry: () => void;
}

function IssueListContent({
  model,
  manualProject,
  error,
  refreshFailed,
  what,
  loadingLabel,
  skeletonRows,
  emptyText,
  filtered,
  onShowSubIssues,
  onToggleTracker,
  trackersOnly,
  onRetry,
}: IssueListProps) {
  const order = useIssueOrder(manualProject !== undefined, "projectPosition");

  if (model === undefined && error !== null)
    return <ProblemState error={error} what={what} onRetry={onRetry} />;

  if (model === undefined)
    return (
      <Skeleton variant="rows" count={skeletonRows} label={loadingLabel} />
    );

  return (
    <div className="flex flex-col gap-4">
      <RefreshNotice failed={refreshFailed} />
      <OrderNotice
        order={order}
        findCurrent={(id) =>
          model.groups
            .flatMap((group) => group.rows)
            .find((row) => row.issue.id === id)?.issue
        }
      />
      {model.hiddenCount > 0 ? (
        <HiddenNote count={model.hiddenCount} onShow={onShowSubIssues} />
      ) : null}
      {model.groups.length === 0 ? (
        <EmptyState
          framed
          level={3}
          heading={
            filtered
              ? `No ${trackersOnly ? "trackers" : "issues"} match`
              : "Nothing here"
          }
        >
          {filtered ? "Try other words or clear the filters." : emptyText}
        </EmptyState>
      ) : (
        model.groups.map((group) => (
          <IssueGroup
            key={group.key}
            group={group}
            order={order}
            onToggleTracker={onToggleTracker}
          />
        ))
      )}
    </div>
  );
}

/**
 * An issue list: the hidden sub-issues note and one folding section per
 * state; or the skeleton, the empty state or the problem.
 */
export const IssueList = memo(IssueListContent);
