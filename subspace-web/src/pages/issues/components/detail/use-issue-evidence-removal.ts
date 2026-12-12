import { useState } from "react";

import {
  useRemoveIssueEvidence,
  useRemoveIssueEvidenceImage,
} from "@/integrations/issues/mutations.ts";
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
  const entry = useRemoveIssueEvidence(issueKey, evidenceId);
  const image = useRemoveIssueEvidenceImage(issueKey, evidenceId);
  const [problem, setProblem] = useState<string | null>(null);

  async function remove(write: () => Promise<unknown>) {
    const generation = queue.generation;

    setProblem(null);

    try {
      await write();

      return generation === queue.generation;
    } catch (error) {
      if (generation !== queue.generation) return false;

      const failure = toApiError(error);

      setProblem(
        failure.kind === "versionConflict"
          ? "This evidence changed. Review it before removing it."
          : writeProblem(failure, "evidence"),
      );

      return false;
    }
  }

  return {
    busy: entry.isPending || image.isPending,
    problem,
    removeEntry: async (version: number) => {
      if (await remove(async () => entry.mutateAsync(version))) {
        queue.clearTarget(target);
        onRemoved();
      }
    },
    removeImage: async (mediaId: string) =>
      remove(async () => image.mutateAsync(mediaId)),
  };
}
