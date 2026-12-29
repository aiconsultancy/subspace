import { createFileRoute } from "@tanstack/react-router";

import { projectTabSearch } from "@/lib/search-params.ts";

import { titleHead } from "@/lib/page-title.ts";
import { DecisionsPage } from "@/pages/decisions/DecisionsPage.tsx";
import { readDecisionsSearch } from "@/pages/decisions/address-values.ts";

const readSearch = projectTabSearch(readDecisionsSearch);

export const Route = createFileRoute("/_shell/projects/$projectKey/decisions")({
  head: () => titleHead("Decisions"),
  validateSearch: readSearch,
  search: {
    middlewares: [({ search, next }) => readSearch(next(search))],
  },
  component: DecisionsPage,
});
