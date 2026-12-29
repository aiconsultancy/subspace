import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { readCatalogueSearch } from "@/pages/document-catalogue/search.ts";
import { DocumentCataloguePage } from "@/pages/document-catalogue/DocumentCataloguePage.tsx";

export const Route = createFileRoute("/_shell/projects/$projectKey/documents/")(
  {
    validateSearch: readCatalogueSearch,
    head: () => titleHead("Documents"),
    component: DocumentCataloguePage,
  },
);
