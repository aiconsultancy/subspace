import { createFileRoute } from "@tanstack/react-router";

import { projectTabSearch } from "@/lib/search-params.ts";

import {
  evidenceHead,
  requireEvidence,
} from "@/pages/project-evidence/route.ts";
import { NotFoundPage } from "@/pages/not-found/NotFoundPage.tsx";
import { readProjectEvidenceSearch } from "@/pages/project-evidence/search.ts";
import { ProjectEvidencePage } from "@/pages/project-evidence/ProjectEvidencePage.tsx";

const readSearch = projectTabSearch(readProjectEvidenceSearch);

export const Route = createFileRoute("/_shell/projects/$projectKey/evidence")({
  validateSearch: readSearch,
  search: {
    middlewares: [({ search, next }) => readSearch(next(search))],
  },
  beforeLoad: requireEvidence,
  head: evidenceHead,
  notFoundComponent: NotFoundPage,
  component: ProjectEvidencePage,
});
