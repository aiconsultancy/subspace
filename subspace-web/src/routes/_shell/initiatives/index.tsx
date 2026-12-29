import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { InitiativesPage } from "@/pages/projects/InitiativesPage.tsx";

export const Route = createFileRoute("/_shell/initiatives/")({
  validateSearch: (search: Record<string, unknown>) => ({
    create:
      search["create"] === true || search["create"] === "true"
        ? true
        : undefined,
  }),
  head: () => titleHead("Initiatives"),
  component: InitiativesPage,
});
