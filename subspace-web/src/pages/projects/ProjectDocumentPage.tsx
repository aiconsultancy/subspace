import { getRouteApi } from "@tanstack/react-router";

import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { toApiError } from "@/lib/api/errors.ts";

import { CatalogueReturn } from "@/pages/documents/components/CatalogueReturn.tsx";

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
  const search = route.useSearch();
  const page = useProjectDocumentPage(key, params.documentId, search.revision);
  const document = page.record;

  useTabTitle(
    routeId,
    title,
    page.snapshot?.title ?? document?.title ?? "Document",
  );

  if (document === undefined)
    return (
      <>
        <PageHeader title="Document" width="narrow" />
        <CatalogueReturn search={search} />
        {page.document.error ? (
          <ProblemState
            error={toApiError(page.document.error)}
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
        title={page.snapshot?.title ?? document.title}
        description={projectDocumentDescription(
          page.project?.name ?? key,
          document,
        )}
        width="wide"
      />
      <CatalogueReturn search={search} />
      <ProjectDocumentContent
        projectKey={key}
        page={page}
        document={document}
      />
    </>
  );
}
