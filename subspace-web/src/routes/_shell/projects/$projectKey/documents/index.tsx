import { createFileRoute } from "@tanstack/react-router";

import { projectTabSearch } from "@/lib/search-params.ts";

import { titleHead } from "@/lib/page-title.ts";
import { readCatalogueSearch } from "@/pages/document-catalogue/search.ts";
import { DocumentCataloguePage } from "@/pages/document-catalogue/DocumentCataloguePage.tsx";

const readSearch = projectTabSearch(readCatalogueSearch);

export const Route = createFileRoute("/_shell/projects/$projectKey/documents/")(
  {
    validateSearch: readSearch,
    search: {
      middlewares: [({ search, next }) => readSearch(next(search))],
    },
    head: () => titleHead("Documents"),
    component: DocumentCataloguePage,
  },
);
