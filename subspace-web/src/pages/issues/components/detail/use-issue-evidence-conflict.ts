import { useState } from "react";

import { readLatest } from "@/integrations/live/refresh.ts";
import { useServices } from "@/app/services-context.ts";
import { issueEvidenceQuery } from "@/integrations/issues/evidence-cache.ts";

import type { IssueEvidence } from "@/integrations/issues/types.ts";

type EvidenceConflict =
  | { readonly version: number; readonly status: "reading" | "failed" }
  | { readonly entry: IssueEvidence; readonly status: "ready" };

/** Allows a draft to use a newer base after reading the conflicting revision. */
export function useIssueEvidenceConflict(
  key: string,
  entry: IssueEvidence | undefined,
) {
  const services = useServices();
  const { queryClient, sessionResets } = services;
  const [conflict, setConflict] = useState<EvidenceConflict | null>(null);

  async function read(version: number) {
    if (entry === undefined) return;

    const scope = sessionResets.scope();

    setConflict({ version, status: "reading" });

    let latest: IssueEvidence | undefined;

    try {
      const { items } = await readLatest(queryClient, {
        ...issueEvidenceQuery(services, key),
        staleTime: 0,
      });

      latest = items.find(
        (candidate) =>
          candidate.id === entry.id && candidate.version >= version,
      );
    } catch {
      // The form keeps the draft and offers to retry the read.
    }

    if (!scope.current) return;

    setConflict(
      latest === undefined
        ? { version, status: "failed" }
        : { entry: latest, status: "ready" },
    );
  }

  const latest = conflict?.status === "ready" ? conflict.entry : undefined;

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
    clear: () => {
      setConflict(null);
    },
    retry:
      conflict?.status === "failed"
        ? () => {
            void read(conflict.version);
          }
        : undefined,
  };
}
