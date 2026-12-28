import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { OrganisationPage } from "@/pages/admin/OrganisationPage.tsx";

export const Route = createFileRoute("/_shell/admin/document-types")({
  head: () => titleHead("Organisation"),
  component: OrganisationPage,
});
