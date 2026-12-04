import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { readString } from "@/lib/search-params.ts";
import { DocumentPage } from "@/pages/documents/DocumentPage.tsx";

interface DocumentSearch {
  readonly revision?: string | undefined;
}

export const Route = createFileRoute("/_shell/documents/$reference")({
  head: ({ params }) => titleHead(params.reference),
  validateSearch: (search: Record<string, unknown>): DocumentSearch => ({
    revision: readString(search["revision"]),
  }),
  component: DocumentPage,
});
