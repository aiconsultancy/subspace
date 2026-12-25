import { createFileRoute, redirect } from "@tanstack/react-router";

import { readDocumentSearch } from "@/lib/document-search.ts";
import { titleHead } from "@/lib/page-title.ts";

export const Route = createFileRoute(
  "/_shell/documents/project/$projectKey/$documentId",
)({
  validateSearch: readDocumentSearch,
  head: () => titleHead("Document"),
  beforeLoad: ({ params, search }) => {
    throw redirect({
      to: "/projects/$projectKey/documents/$documentId",
      params,
      search,
      replace: true,
    });
  },
});
