import { createFileRoute } from "@tanstack/react-router";

import {
  evidenceHead,
  requireEvidence,
} from "@/pages/project-evidence/route.ts";
import { NotFoundPage } from "@/pages/not-found/NotFoundPage.tsx";
import { readProjectEvidenceSearch } from "@/pages/project-evidence/search.ts";
import { ProjectEvidencePage } from "@/pages/project-evidence/ProjectEvidencePage.tsx";

export const Route = createFileRoute("/_shell/projects/$projectKey/evidence")({
  validateSearch: readProjectEvidenceSearch,
  beforeLoad: requireEvidence,
  head: evidenceHead,
  notFoundComponent: NotFoundPage,
  component: ProjectEvidencePage,
});
