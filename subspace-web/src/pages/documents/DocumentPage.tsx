import { getRouteApi } from "@tanstack/react-router";

import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { draftDenied } from "@/integrations/documents/queries.ts";
import { revisionSearch } from "@/lib/document-search.ts";

import { CatalogueReturn } from "./components/CatalogueReturn.tsx";
import { DocumentPending } from "./components/DocumentPending.tsx";
import { EditableDocument } from "./EditableDocument.tsx";
import { DocumentContent } from "./DocumentContent.tsx";
import { documentKindLabel, parseRevision } from "./document-view.ts";
import { useDocumentPage } from "./use-document-page.ts";

const route = getRouteApi("/_shell/documents/$reference");

/**
 * `/documents/<reference>`: an issue document at its latest revision, or
 * at the one `?revision=` names, with its reviews, approval and revision
 * list.
 */
export function DocumentPage() {
  const reference = route.useParams().reference.trim().toUpperCase();
  const navigate = route.useNavigate();
  const search = route.useSearch();
  const requested = parseRevision(search.revision?.toString());
  const page = useDocumentPage(reference, requested);
  const document = page.kept;

  const hidden = page.record === undefined;

  // Whether its issue takes changes is not known before that has been read.
  const available =
    page.issue.data === undefined && !draftDenied(page.issue.error)
      ? undefined
      : page.visibleIssue?.archivedAt === null && requested.kind !== "invalid";

  return (
    <>
      {hidden ? (
        <DocumentPending
          kind="issue"
          reference={page.document.data?.reference ?? reference}
          search={search}
          error={page.document.error}
          onRetry={page.handleRetry}
        />
      ) : null}
      {document === undefined ? null : (
        <EditableDocument
          key={JSON.stringify([reference, search.revision])}
          kind="issue"
          hidden={hidden}
          documentId={document.id}
          project={page.project}
          latest={document}
          revision={document.revision}
          older={page.selected}
          archived={document.archived}
          available={available}
          failed={available === undefined && page.issue.isError}
          ready={page.older === null || page.selected?.number === page.older}
          onRefresh={page.handleRetry}
          onPublished={() => {
            void navigate({ search: revisionSearch(search), replace: true });
          }}
          title={document.reference}
          description={`${documentKindLabel(document.type, document.subtype)} document`}
        >
          <CatalogueReturn search={search} issue />
          <RefreshNotice failed={page.document.isRefetchError} />
          <DocumentContent
            reference={reference}
            requested={requested}
            document={document}
            page={page}
          />
        </EditableDocument>
      )}
    </>
  );
}
