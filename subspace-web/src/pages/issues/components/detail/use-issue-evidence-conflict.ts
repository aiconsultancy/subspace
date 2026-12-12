import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { issueEvidenceQuery } from "@/integrations/issues/queries.ts";

import type { IssueEvidence } from "@/integrations/issues/types.ts";

interface EvidenceConflict {
  readonly version: number;
  readonly status: "reading" | "failed" | "ready";
}

/** Allows a draft to use a newer base after reading the conflicting revision. */
export function useIssueEvidenceConflict(
  key: string,
  entry: IssueEvidence | undefined,
) {
  const { api, queryClient, sessionResets } = useServices();
  const [conflict, setConflict] = useState<EvidenceConflict | null>(null);

  async function read(version: number) {
    if (entry === undefined) return;

    const generation = sessionResets.generation;

    setConflict({ version, status: "reading" });

    let found = false;

    try {
      const entries = await queryClient.query({
        ...issueEvidenceQuery(api, key),
        staleTime: 0,
      });

      found = entries.some(
        (candidate) =>
          candidate.id === entry.id && candidate.version >= version,
      );
    } catch {
      // The form keeps the draft and offers to retry the read.
    }

    if (generation !== sessionResets.generation) return;

    setConflict({ version, status: found ? "ready" : "failed" });
  }

  const latest =
    conflict?.status === "ready" &&
    entry !== undefined &&
    entry.version >= conflict.version
      ? entry
      : undefined;

  const blocked = conflict !== null && latest === undefined;
  let message: string | null = null;

  if (conflict !== null) {
    const person = latest?.updatedBy?.displayName ?? "Someone else";
    const introduction = `${person} changed this evidence while you were editing. Your changes are kept.`;

    if (latest !== undefined)
      message = `${introduction} Save again to apply them.`;
    else if (conflict.status === "reading")
      message = `${introduction} Reading the latest revision…`;
    else
      message = `${introduction} The latest revision could not be read. Try reading it again before saving.`;
  }

  return {
    latest,
    blocked,
    message,
    read,
    retry:
      blocked && conflict.status !== "reading"
        ? () => {
            void read(conflict.version);
          }
        : undefined,
  };
}
