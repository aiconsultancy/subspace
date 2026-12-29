import { ProjectPageHeader } from "@/pages/projects/ProjectPageHeader.tsx";

import { ProjectEvidenceContent } from "./ProjectEvidenceContent.tsx";
import { ProjectEvidenceFilters } from "./ProjectEvidenceFilters.tsx";
import { useProjectEvidencePage } from "./use-project-evidence-page.ts";

/** A project's evidence and screenshots, grouped and filtered from the URL. */
export function ProjectEvidencePage() {
  const page = useProjectEvidencePage();
  const { selection } = page.directory;

  return (
    <>
      <ProjectPageHeader
        project={
          page.inProject && selection.status === "selected"
            ? selection.project
            : null
        }
        current="Evidence"
        title="Project evidence"
        description="Screenshots and notes that show each issue was solved, project by project."
        width="full"
      />
      <div className="flex min-w-0 flex-col gap-3">
        {selection.status === "selected" || selection.status === "missing" ? (
          <ProjectEvidenceFilters
            selection={selection}
            filters={page.filters}
            search={page.search}
            onProject={page.inProject ? undefined : page.handleProjectChange}
            onChange={page.handleFiltersChange}
            onClear={page.handleClearFilters}
          />
        ) : null}
        <ProjectEvidenceContent page={page} />
      </div>
    </>
  );
}
