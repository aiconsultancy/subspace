import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { isDocumentId, readDocumentSearch } from "@/lib/document-search.ts";
import { AnyDocumentPage } from "@/pages/documents/AnyDocumentPage.tsx";
import { documentTitle } from "@/pages/projects/tab-titles.ts";

export const Route = createFileRoute("/_shell/documents/$reference")({
  validateSearch: readDocumentSearch,
  loader: ({ context, params: { reference } }) => ({
    title: isDocumentId(reference)
      ? documentTitle(context.queryClient, reference)
      : reference.trim().toUpperCase(),
  }),
  head: ({ loaderData }) => titleHead(loaderData?.title ?? "Document"),
  component: AnyDocumentPage,
});
