import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { DecisionsPage } from "@/pages/decisions/DecisionsPage.tsx";
import { readDecisionsSearch } from "@/pages/decisions/address-values.ts";

export const Route = createFileRoute("/_shell/projects/$projectKey/decisions")({
  head: () => titleHead("Decisions"),
  validateSearch: readDecisionsSearch,
  component: DecisionsPage,
});
