import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { readProjectEvidenceSearch } from "@/pages/project-evidence/filters.ts";
import { ProjectEvidencePage } from "@/pages/project-evidence/ProjectEvidencePage.tsx";

export const Route = createFileRoute("/_shell/project-evidence/")({
  validateSearch: readProjectEvidenceSearch,
  head: () => titleHead("Project evidence"),
  component: ProjectEvidencePage,
});
