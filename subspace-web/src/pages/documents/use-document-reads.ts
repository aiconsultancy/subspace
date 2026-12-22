import {
  useApprovals,
  useDocument,
  useReviewStatus,
  useRevision,
  useRevisionApprovalEvidence,
  useRevisions,
} from "@/integrations/documents/queries.ts";
import { useIssue } from "@/integrations/issues/queries.ts";
import { unlessGone } from "@/lib/api/errors.ts";

import type { RequestedRevision } from "./document-view.ts";

/**
 * Every read the document page makes, in parallel once the document is
 * known: its revisions, the asked-for older revision, the review status of
 * the revision on screen, its issue, and (on the latest revision only) the
 * issue's approvals. An invalid `?revision=` reads nothing for it.
 * `record` is the document, gone after a 403 or 404 even when cached.
 */
export function useDocumentReads(
  reference: string,
  requested: RequestedRevision,
) {
  const document = useDocument(reference);
  const record = unlessGone(document.data, document.error);
  const latest = record?.revision;
  const issueId = record?.issueId ?? null;
  const asked = requested.kind === "number" ? requested.number : null;

  const older =
    asked !== null && latest !== undefined && asked !== latest ? asked : null;

  const shown =
    requested.kind === "invalid" || latest === undefined
      ? null
      : (asked ?? latest);

  const revisions = useRevisions(reference, latest !== undefined);
  const issue = useIssue(issueId ?? "", issueId !== null);
  const snapshot = useRevision(reference, older);
  const selected = unlessGone(snapshot.data, snapshot.error);

  return {
    document,
    record,
    older,
    shown,
    revisions,
    entries: unlessGone(revisions.data, revisions.error),
    snapshot,
    selected,
    history: useRevisionApprovalEvidence(
      reference,
      older === null || selected?.number === shown ? shown : null,
    ),
    review: useReviewStatus(reference, shown),
    issue,
    visibleIssue: unlessGone(issue.data, issue.error),
    approvals: useApprovals(
      reference,
      shown !== null && shown === latest ? issueId : null,
    ),
  };
}
