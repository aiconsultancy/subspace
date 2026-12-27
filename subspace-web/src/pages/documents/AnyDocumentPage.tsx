import { Navigate, getRouteApi } from "@tanstack/react-router";

import { useDocumentPlace } from "@/integrations/documents/queries.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { unlessGone } from "@/lib/api/errors.ts";
import { isDocumentId } from "@/lib/document-search.ts";

import { DocumentPending } from "./components/DocumentPending.tsx";
import { DocumentPage } from "./DocumentPage.tsx";
import { UnplacedDocument } from "./UnplacedDocument.tsx";
import { missingRevision, parseRevision } from "./document-view.ts";

const route = getRouteApi("/_shell/documents/$reference");

/**
 * `/documents/<reference>`: an issue document by its key, or a document of
 * any kind by its ID, which is all that workspace search has of one. A
 * project's or an initiative's opens in a project, where its revisions and
 * editing are, when there is one.
 */
export function AnyDocumentPage() {
  const reference = route.useParams().reference.trim();
  const search = route.useSearch();
  const byId = isDocumentId(reference);
  const query = useDocumentPlace(reference, byId);
  const directory = useProjectDirectory();
  const place = unlessGone(query.data, query.error);

  if (!byId || place?.kind === "issue") return <DocumentPage />;

  if (place === undefined || directory.data === undefined)
    return (
      <DocumentPending
        kind="project"
        search={search}
        error={place === undefined ? query.error : directory.error}
        onRetry={() => {
          void query.refetch();
          void directory.refetch();
        }}
      />
    );

  const project = directory.data.find(({ id }) => id === place.projectId);

  if (project === undefined)
    return (
      <UnplacedDocument
        document={place.document}
        missing={missingRevision(
          parseRevision(search.revision?.toString()),
          place.document.revisionNumber,
        )}
        refreshFailed={query.isRefetchError}
      />
    );

  return (
    <Navigate
      to="/projects/$projectKey/documents/$documentId"
      params={{ projectKey: project.key, documentId: reference }}
      search={search}
      replace
    />
  );
}
