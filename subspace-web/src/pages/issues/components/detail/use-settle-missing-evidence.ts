import { useEffect } from "react";

import { useServices } from "@/app/services-context.ts";
import { removeCachedEvidenceEntry } from "@/integrations/issues/evidence-cache.ts";
import { useIssueEvidenceEntry } from "@/integrations/issues/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";

import type { EvidenceIssue } from "@/integrations/issues/types.ts";

const removedKinds: ReadonlySet<string> = new Set([
  "evidenceNotFound",
  "evidenceRemoved",
]);

/**
 * A list read that stops at the page cap, or fails, cannot say whether the entry being
 * edited was removed. Its own read can: a typed answer that it has gone marks it removed,
 * so the editor offers to add the draft as new evidence.
 */
export function useSettleMissingEvidence(
  issue: EvidenceIssue,
  evidenceId: string | undefined,
  unsettled: boolean,
) {
  const services = useServices();

  const { error } = useIssueEvidenceEntry(
    issue,
    evidenceId ?? "",
    unsettled && evidenceId !== undefined,
  );

  const gone =
    error !== null && evidenceId !== undefined && unsettled
      ? removedKinds.has(toApiError(error).kind)
      : false;

  useEffect(() => {
    if (gone && evidenceId !== undefined)
      removeCachedEvidenceEntry(services, issue.id, evidenceId);
  }, [gone, evidenceId, issue.id, services]);
}
