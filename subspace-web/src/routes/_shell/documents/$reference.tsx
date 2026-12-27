import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { isDocumentId, readDocumentSearch } from "@/lib/document-search.ts";
import { AnyDocumentPage } from "@/pages/documents/AnyDocumentPage.tsx";

export const Route = createFileRoute("/_shell/documents/$reference")({
  head: ({ params: { reference } }) =>
    titleHead(
      isDocumentId(reference) ? "Document" : reference.trim().toUpperCase(),
    ),
  validateSearch: readDocumentSearch,
  component: AnyDocumentPage,
});
