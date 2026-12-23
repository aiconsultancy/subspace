import { useIdentity } from "@/integrations/identity/queries.ts";
import { editableProjects } from "@/integrations/issues/access.ts";
import { useReorderIssue } from "@/integrations/issues/mutations.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";
import { conflictText } from "@/pages/issues/use-board-moves.ts";

import type { IssueSummary } from "@/integrations/issues/types.ts";

/** One pending move and one announcement for the whole list, even if a
 * concurrent edit takes the issue out of its group during the refresh. */
export function useIssueOrder(
  enabled: boolean,
  scope: "projectPosition" | "subIssuePosition",
  findCurrent: (id: string) => IssueSummary | undefined,
) {
  const identity = useIdentity();
  const directory = useProjectDirectory();
  const mutation = useReorderIssue();

  const editable = new Set(
    editableProjects(identity, directory.data ?? []).map(
      (project) => project.key,
    ),
  );

  if (!enabled || editable.size === 0) return { notice: null, order: null };

  const move = mutation.variables;
  const current = move && findCurrent(move.issue.id);
  const error = mutation.error && toApiError(mutation.error);

  const notice = (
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
                identity.me.userId,
              )
            : `${move.issue.identifier}: ${writeProblem(error, "issue")}`}
        </p>
      ) : null}
    </>
  );

  return { notice, order: { scope, editable, mutation } };
}

export type IssueOrder = ReturnType<typeof useIssueOrder>["order"];
