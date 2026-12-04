import {
  useApprovals,
  useDocument,
  useReviewStatus,
  useRevision,
  useRevisions,
} from "@/integrations/documents/queries.ts";
import { useIssue } from "@/integrations/issues/queries.ts";

import type { RequestedRevision } from "./document-view.ts";

/**
 * Every read the document page makes, in parallel once the document is
 * known: its revisions, the asked-for older revision, the review status of
 * the revision on screen, its issue, and (on the latest revision only) the
 * issue's approvals. An invalid `?revision=` reads nothing for it.
 */
export function useDocumentReads(
  reference: string,
  requested: RequestedRevision,
) {
  const document = useDocument(reference);
  const latest = document.data?.revision;
  const issueId = document.data?.issueId ?? null;
  const asked = requested.kind === "number" ? requested.number : null;

  const older =
    asked !== null && latest !== undefined && asked !== latest ? asked : null;

  const shown =
    requested.kind === "invalid" || latest === undefined
      ? null
      : (asked ?? latest);

  return {
    document,
    older,
    shown,
    revisions: useRevisions(reference, latest !== undefined),
    snapshot: useRevision(reference, older),
    review: useReviewStatus(reference, shown),
    issue: useIssue(issueId ?? "", issueId !== null),
    approvals: useApprovals(
      reference,
      shown !== null && shown === latest ? issueId : null,
    ),
  };
}
