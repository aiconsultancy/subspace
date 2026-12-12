import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { NotFoundPage } from "@/pages/not-found/NotFoundPage.tsx";

import { ProjectEvidenceContent } from "./ProjectEvidenceContent.tsx";
import { ProjectEvidenceFilters } from "./ProjectEvidenceFilters.tsx";
import { useProjectEvidencePage } from "./use-project-evidence-page.ts";

/** A project's evidence and screenshots, grouped and filtered from the URL. */
export function ProjectEvidencePage() {
  const page = useProjectEvidencePage();
  const { selection } = page.directory;

  if (!page.supported) return <NotFoundPage />;

  return (
    <>
      <PageHeader
        title="Project evidence"
        description="Screenshots and notes that show each issue was solved, project by project."
        width="full"
      />
      <div className="flex min-w-0 flex-col gap-3">
        {selection.status === "selected" || selection.status === "missing" ? (
          <ProjectEvidenceFilters
            selection={selection}
            filters={page.filters}
            onProject={page.handleProjectChange}
            onChange={page.handleFiltersChange}
          />
        ) : null}
        <ProjectEvidenceContent page={page} />
      </div>
    </>
  );
}
