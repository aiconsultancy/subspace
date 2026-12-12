import { createFileRoute, notFound } from "@tanstack/react-router";

import { cachedIdentity } from "@/integrations/identity/queries.ts";
import { titleHead } from "@/lib/page-title.ts";
import { NotFoundPage } from "@/pages/not-found/NotFoundPage.tsx";
import { readProjectEvidenceSearch } from "@/pages/project-evidence/filters.ts";
import { ProjectEvidencePage } from "@/pages/project-evidence/ProjectEvidencePage.tsx";

export const Route = createFileRoute("/_shell/project-evidence/")({
  validateSearch: readProjectEvidenceSearch,
  beforeLoad: ({ context }) => {
    const identity = cachedIdentity(context.queryClient);

    if (!identity?.me.features.includes("projectEvidence")) throw notFound();
  },
  head: ({ match }) =>
    titleHead(
      match.status === "notFound" ? "Page not found" : "Project evidence",
    ),
  notFoundComponent: NotFoundPage,
  component: ProjectEvidencePage,
});
