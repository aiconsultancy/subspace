import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { ProjectDocumentPage } from "@/pages/projects/ProjectDocumentPage.tsx";

export const Route = createFileRoute(
  "/_shell/projects/$projectKey/documents/$documentId",
)({
  head: ({ params }) => titleHead(params.documentId),
  component: ProjectDocumentPage,
});
