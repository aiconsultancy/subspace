import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { toApiError } from "@/lib/api/errors.ts";

import { documentProblem } from "@/pages/documents/document-view.ts";
import { CatalogueReturn } from "./CatalogueReturn.tsx";

import type { DocumentSearch } from "@/lib/document-search.ts";

interface DocumentPendingProps {
  readonly reference?: string;
  readonly search: DocumentSearch;
  readonly error: Error | null;
  readonly onRetry: () => void;
}

export function DocumentPending({
  reference,
  search,
  error,
  onRetry,
}: DocumentPendingProps) {
  return (
    <>
      <PageHeader title={reference ?? "Document"} />
      <CatalogueReturn search={search} issue={reference !== undefined} />
      {error ? (
        <ProblemState
          error={reference ? documentProblem(error) : toApiError(error)}
          what="document"
          onRetry={onRetry}
        />
      ) : (
        <Skeleton variant="block" height={320} label="Loading the document" />
      )}
    </>
  );
}
