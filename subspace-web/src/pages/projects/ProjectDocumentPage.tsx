import { getRouteApi } from "@tanstack/react-router";

import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { toApiError } from "@/lib/api/errors.ts";

import { ProjectDocumentContent } from "./ProjectDocumentContent.tsx";
import { projectDocumentDescription } from "./project-documents.ts";
import { useProjectDocumentPage } from "./use-project-document-page.ts";
import { useTabTitle } from "./use-tab-title.ts";

const routeId = "/_shell/projects/$projectKey/documents/$documentId";
const route = getRouteApi(routeId);

/**
 * `/projects/<key>/documents/<id>`: one project document at its current
 * revision. Read only: project documents are written in Subspace Desktop.
 */
export function ProjectDocumentPage() {
  const params = route.useParams();
  const key = params.projectKey.trim().toUpperCase();
  const { title } = route.useLoaderData();
  const page = useProjectDocumentPage(key, params.documentId);
  const document = page.document.data;

  useTabTitle(routeId, title, document?.title ?? "Document");

  if (document === undefined)
    return (
      <>
        <PageHeader title="Document" width="narrow" />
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
        title={document.title}
        description={projectDocumentDescription(
          page.project?.name ?? key,
          document,
        )}
        width="narrow"
      />
      <ProjectDocumentContent
        projectKey={key}
        project={page.project}
        document={document}
        readOnly={page.readOnly}
      />
    </>
  );
}
