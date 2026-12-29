import { getRouteApi, useLocation } from "@tanstack/react-router";

import { revisionSearch } from "@/lib/document-search.ts";
import { DocumentActions } from "@/pages/documents/DocumentActions.tsx";
import { EditableDocument } from "@/pages/documents/EditableDocument.tsx";
import { BesideDraft } from "@/pages/documents/BesideDraft.tsx";
import { DocumentPending } from "@/pages/documents/components/DocumentPending.tsx";

import { ProjectDocumentContent } from "./ProjectDocumentContent.tsx";
import { projectDocumentDescription } from "./project-documents.ts";
import { useProjectDocumentPage } from "./use-project-document-page.ts";
import { useTabTitle } from "./use-tab-title.ts";

const routeId = "/_shell/projects/$projectKey/documents/$documentId";
const route = getRouteApi(routeId);

/**
 * `/projects/<key>/documents/<id>`: a published project document and its revision history.
 */
export function ProjectDocumentPage() {
  const params = route.useParams();
  const key = params.projectKey.trim().toUpperCase();
  const { title } = route.useLoaderData();
  const navigate = route.useNavigate();
  const search = route.useSearch();
  const page = useProjectDocumentPage(key, params.documentId, search.revision);
  const document = page.kept;

  const created = useLocation({
    select: (location) => location.state.documentCreated === true,
  });

  useTabTitle(
    routeId,
    title,
    page.snapshot?.title ?? page.record?.title ?? "Document",
  );

  const hidden = page.record === undefined;

  return (
    <>
      {hidden ? (
        <DocumentPending
          kind="project"
          search={search}
          error={page.document.error}
          onRetry={page.handleRetry}
        />
      ) : null}
      {document === undefined ? null : (
        <EditableDocument
          key={JSON.stringify([key, document.id, search.revision])}
          kind="project"
          hidden={hidden}
          startEditing={created && document.revisionNumber === 1}
          documentId={document.id}
          project={page.project}
          latest={document}
          reviewDocument={document}
          revision={document.revisionNumber}
          older={page.snapshot}
          archived={document.archivedAt !== null}
          available={page.requested.kind !== "invalid"}
          ready={page.older === null || page.snapshot?.number === page.older}
          action={<DocumentActions document={document} />}
          sidebar
          renderEditor={(editor) => (
            <BesideDraft document={document} hidden={hidden}>
              {editor}
            </BesideDraft>
          )}
          onRefresh={page.handleRetry}
          onPublished={() => {
            void navigate({ search: revisionSearch(search), replace: true });
          }}
          title={page.snapshot?.title ?? document.title}
          description={projectDocumentDescription(
            page.project?.name ?? key,
            document,
          )}
        >
          <ProjectDocumentContent
            projectKey={key}
            page={page}
            document={document}
            search={search}
          />
        </EditableDocument>
      )}
    </>
  );
}
