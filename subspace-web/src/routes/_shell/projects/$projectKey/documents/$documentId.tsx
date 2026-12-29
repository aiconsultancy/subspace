import { createFileRoute } from "@tanstack/react-router";

import { readDocumentSearch } from "@/lib/document-search.ts";
import { titleHead } from "@/lib/page-title.ts";
import { projectDocumentTitle } from "@/pages/projects/tab-titles.ts";
import { ProjectDocumentPage } from "@/pages/projects/ProjectDocumentPage.tsx";

export const Route = createFileRoute(
  "/_shell/projects/$projectKey/documents/$documentId",
)({
  validateSearch: readDocumentSearch,
  loader: ({ context, params }) => ({
    title: projectDocumentTitle(
      context.queryClient,
      params.projectKey,
      params.documentId,
    ),
  }),
  head: ({ loaderData }) => titleHead(loaderData?.title ?? "Document"),
  component: ProjectDocumentPage,
});
