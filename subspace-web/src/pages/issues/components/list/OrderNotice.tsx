import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";
import { conflictText } from "@/pages/issues/use-board-moves.ts";

import type { IssueSummary } from "@/integrations/issues/types.ts";
import type { IssueOrder } from "./use-issue-order.ts";

interface OrderNoticeProps {
  readonly order: IssueOrder;
  readonly findCurrent: (id: string) => IssueSummary | undefined;
}

/** Announce a completed move, or show what changed before it could save. */
export function OrderNotice({ order, findCurrent }: OrderNoticeProps) {
  if (!order) return null;

  const { mutation, userId } = order;
  const move = mutation.variables;
  const error = mutation.error && toApiError(mutation.error);

  const current =
    error?.kind === "versionConflict" && move
      ? findCurrent(move.issue.id)
      : undefined;

  return (
    <>
      <output className="sr-only">
        {mutation.isSuccess && move
          ? `${move.issue.identifier} moved ${move.direction === "up" ? "before" : "after"} ${move.anchor.identifier}.`
          : ""}
      </output>
      {error && move ? (
        <p role="alert" className="px-4 py-2 text-sm text-destructive">
          {error.kind === "versionConflict"
            ? conflictText(
                move.issue.identifier,
                current && current.version > move.issue.version
                  ? current
                  : null,
                userId,
              )
            : `${move.issue.identifier}: ${writeProblem(error, "issue")}`}
        </p>
      ) : null}
    </>
  );
}
