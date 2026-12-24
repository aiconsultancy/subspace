import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { readString } from "@/lib/search-params.ts";
import { DocumentCataloguePage } from "@/pages/document-catalogue/DocumentCataloguePage.tsx";

export const Route = createFileRoute("/_shell/documents/")({
  validateSearch: ({ project, tab, scope, q, cursor }) => ({
    project: readString(project),
    tab: (tab ?? scope) === "issue" ? ("issue" as const) : undefined,
    q: readString(q)?.slice(0, 200),
    cursor: readString(cursor),
  }),
  head: () => titleHead("Documents"),
  component: DocumentCataloguePage,
});
