import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";

import { HiddenNote } from "./HiddenNote.tsx";
import { IssueGroup } from "./IssueGroup.tsx";

import type { IssueListModel } from "@/integrations/issues/tree.ts";
import type { ApiError } from "@/lib/api/errors.ts";

export interface IssueListProps {
  /** The grouped rows, or undefined before the first answer. */
  readonly model: IssueListModel | undefined;
  /** The failure when there are no rows to show. */
  readonly error: ApiError | null;
  /** A refresh failed while rows are on screen. */
  readonly refreshFailed: boolean;
  /** What failed, for the problem state ("list", "project"). */
  readonly what: string;
  readonly loadingLabel: string;
  readonly skeletonRows: number;
  /** The empty state's text when nothing is filtered. */
  readonly emptyText: string;
  /** A search or filter narrows the list. */
  readonly filtered: boolean;
  readonly onShowSubIssues: () => void;
  readonly onRetry: () => void;
  readonly onSignIn: () => void;
}

/**
 * An issue list: the hidden sub-issues note and one folding section per
 * state; or the skeleton, the empty state or the problem.
 */
export function IssueList({
  model,
  error,
  refreshFailed,
  what,
  loadingLabel,
  skeletonRows,
  emptyText,
  filtered,
  onShowSubIssues,
  onRetry,
  onSignIn,
}: IssueListProps) {
  if (model === undefined && error !== null)
    return (
      <ProblemState
        error={error}
        what={what}
        onRetry={onRetry}
        onSignIn={onSignIn}
      />
    );

  if (model === undefined)
    return (
      <Skeleton variant="rows" count={skeletonRows} label={loadingLabel} />
    );

  return (
    <div className="flex flex-col gap-4">
      {refreshFailed ? (
        <output className="text-[13px] text-muted-foreground">
          The list could not refresh. It shows the issues as they were.
        </output>
      ) : null}
      {model.hiddenCount > 0 ? (
        <HiddenNote count={model.hiddenCount} onShow={onShowSubIssues} />
      ) : null}
      {model.groups.length === 0 ? (
        <EmptyState
          framed
          level={3}
          heading={filtered ? "No issues match" : "Nothing here"}
        >
          {filtered ? "Try other words or clear the filters." : emptyText}
        </EmptyState>
      ) : (
        model.groups.map((group) => (
          <IssueGroup key={group.key} group={group} />
        ))
      )}
    </div>
  );
}
