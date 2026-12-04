import { getRouteApi } from "@tanstack/react-router";

import { PagePlaceholder } from "@/components/patterns/PagePlaceholder.tsx";

const route = getRouteApi("/_shell/projects/$projectKey/documents/$documentId");

export function ProjectDocumentPage() {
  const { documentId } = route.useParams();

  return (
    <PagePlaceholder title={documentId} description="A project document." />
  );
}
