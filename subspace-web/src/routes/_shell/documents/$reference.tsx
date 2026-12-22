import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { readDocumentSearch } from "@/lib/document-search.ts";
import { DocumentPage } from "@/pages/documents/DocumentPage.tsx";

export const Route = createFileRoute("/_shell/documents/$reference")({
  head: ({ params }) => titleHead(params.reference.trim().toUpperCase()),
  validateSearch: readDocumentSearch,
  component: DocumentPage,
});
