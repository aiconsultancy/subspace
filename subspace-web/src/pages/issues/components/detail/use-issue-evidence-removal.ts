import { useState } from "react";

import { useRemoveIssueEvidence } from "@/integrations/issues/mutations.ts";
import { useIssueUploads } from "@/integrations/issues/uploads.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

/** Removes an entry or screenshot and reports failed writes beside the entry. */
export function useIssueEvidenceRemoval(
  issueKey: string,
  evidenceId: string,
  onRemoved: () => void,
) {
  const target = {
    key: issueKey,
    kind: "evidence",
    evidenceId,
  } as const;

  const queue = useIssueUploads();
  const remove = useRemoveIssueEvidence(issueKey, evidenceId);
  const [problem, setProblem] = useState<string | null>(null);

  async function removeEvidence(
    removal: { readonly version: number } | { readonly mediaId: string },
  ) {
    setProblem(null);

    try {
      await remove.mutateAsync(removal);

      if ("version" in removal) {
        queue.clearTarget(target);
        onRemoved();
      }
    } catch (error) {
      const failure = toApiError(error);

      setProblem(
        failure.kind === "versionConflict"
          ? "This evidence changed. Review it before removing it."
          : writeProblem(failure, "evidence"),
      );
    }
  }

  return { busy: remove.isPending, problem, removeEvidence };
}
