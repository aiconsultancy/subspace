import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { toApiError } from "@/lib/api/errors.ts";

import { documentProblem } from "@/pages/documents/document-view.ts";
import { CatalogueReturn } from "./CatalogueReturn.tsx";

import type { DocumentSearch } from "@/lib/document-search.ts";

type DocumentPendingProps = (
  | { readonly kind: "issue"; readonly reference: string }
  | { readonly kind: "project" }
) & {
  readonly search: DocumentSearch;
  readonly error: Error | null;
  readonly onRetry: () => void;
};

export function DocumentPending(props: DocumentPendingProps) {
  const { search, error, onRetry } = props;
  const issue = props.kind === "issue";

  return (
    <>
      <PageHeader title={issue ? props.reference : "Document"} />
      <CatalogueReturn search={search} issue={issue} />
      {error ? (
        <ProblemState
          error={issue ? documentProblem(error) : toApiError(error)}
          what="document"
          onRetry={onRetry}
        />
      ) : (
        <Skeleton variant="block" height={320} label="Loading the document" />
      )}
    </>
  );
}
