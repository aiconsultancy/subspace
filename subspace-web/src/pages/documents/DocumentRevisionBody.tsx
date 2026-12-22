import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { isApiError, toApiError } from "@/lib/api/errors.ts";

import { DocumentSplit } from "./DocumentSplit.tsx";
import { RevisionUnavailable } from "./components/RevisionUnavailable.tsx";

import type { IssueDocument } from "@/integrations/documents/types.ts";
import type { RequestedRevision } from "./document-view.ts";
import type { DocumentPageState } from "./use-document-page.ts";

export interface DocumentRevisionBodyProps {
  readonly reference: string;
  readonly requested: RequestedRevision;
  readonly document: IssueDocument;
  readonly page: DocumentPageState;
}

/**
 * The revision on screen, or why it is not: a `?revision=` that names no
 * revision, an older revision still loading, or one that failed.
 */
export function DocumentRevisionBody({
  reference,
  requested,
  document,
  page,
}: DocumentRevisionBodyProps) {
  const unavailable = (asked: string) => (
    <RevisionUnavailable
      asked={asked}
      reference={reference}
      latest={document.revision}
    />
  );

  if (requested.kind === "invalid") return unavailable(requested.text);

  if (page.older !== null && page.selected?.number !== page.older) {
    const error = page.snapshot.error;

    if (error === null)
      return (
        <Skeleton variant="block" height={320} label="Loading the revision" />
      );

    return isApiError(error, "notFound") ? (
      unavailable(String(page.older))
    ) : (
      <ProblemState
        error={toApiError(error)}
        what="revision"
        onRetry={page.handleRetry}
      />
    );
  }

  return (
    <DocumentSplit reference={reference} document={document} page={page} />
  );
}
