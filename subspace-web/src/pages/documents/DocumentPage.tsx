import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { getRouteApi } from "@tanstack/react-router";

import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";

import { CatalogueReturn } from "./components/CatalogueReturn.tsx";
import { DocumentContent } from "./DocumentContent.tsx";
import {
  documentKindLabel,
  documentProblem,
  parseRevision,
} from "./document-view.ts";
import { useDocumentPage } from "./use-document-page.ts";

const route = getRouteApi("/_shell/documents/$reference");

/**
 * `/documents/<reference>`: an issue document at its latest revision, or
 * at the one `?revision=` names, with its reviews, approval and revision
 * list. Read only for everyone.
 */
export function DocumentPage() {
  const reference = route.useParams().reference.trim().toUpperCase();
  const search = route.useSearch();
  const requested = parseRevision(search.revision?.toString());
  const page = useDocumentPage(reference, requested);
  const document = page.record;

  if (document === undefined)
    return (
      <>
        <PageHeader title={reference} />
        <CatalogueReturn search={search} issue />
        {page.document.error ? (
          <ProblemState
            error={documentProblem(page.document.error)}
            what="document"
            onRetry={page.handleRetry}
          />
        ) : (
          <Skeleton variant="block" height={320} label="Loading the document" />
        )}
      </>
    );

  return (
    <>
      <PageHeader
        title={reference}
        description={`${documentKindLabel(document.type, document.subtype)} document`}
      />
      <CatalogueReturn search={search} issue />
      <RefreshNotice failed={page.document.isRefetchError} />
      <DocumentContent
        reference={reference}
        requested={requested}
        document={document}
        page={page}
      />
    </>
  );
}
