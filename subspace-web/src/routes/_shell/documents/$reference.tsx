import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { readString } from "@/lib/search-params.ts";
import { DocumentPage } from "@/pages/documents/DocumentPage.tsx";

interface DocumentSearch {
  /** A number when the URL holds one, so links write `?revision=3` unquoted. */
  readonly revision?: number | string | undefined;
}

export const Route = createFileRoute("/_shell/documents/$reference")({
  head: ({ params }) => titleHead(params.reference.trim().toUpperCase()),
  validateSearch: (search: Record<string, unknown>): DocumentSearch => ({
    revision:
      typeof search["revision"] === "number"
        ? search["revision"]
        : readString(search["revision"]),
  }),
  component: DocumentPage,
});
