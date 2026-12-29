import { NewIssueAction } from "./components/NewIssueAction.tsx";
import { ProjectIssuesSection } from "./components/ProjectIssuesSection.tsx";
import { EvidenceFilterChip } from "./components/list/EvidenceFilterChip.tsx";
import { ProjectPageHeader } from "@/pages/projects/ProjectPageHeader.tsx";
import { ProjectSelect } from "@/pages/projects/ProjectSelect.tsx";
import { ReadOnlyNote } from "./components/list/ReadOnlyNote.tsx";
import { useIssueLayout } from "./use-issue-layout.ts";
import { useListControls, useUrlIssueSearch } from "./use-list-controls.ts";
import { useProjectIssues } from "./use-project-issues.ts";

import type { IssuesSearch } from "./issue-search.ts";

interface ProjectWorkPageProps {
  readonly search: IssuesSearch;
  readonly onSearch: (patch: IssuesSearch, replace?: boolean) => void;
  readonly trackersOnly?: boolean;
  readonly inProject?: boolean;
}

/** A project's work, as a state-grouped list or board. */
export function ProjectWorkPage({
  search: { project: projectKey, view, layout: requestedLayout, ...filters },
  onSearch,
  trackersOnly = false,
  inProject = false,
}: ProjectWorkPageProps) {
  const controls = useListControls();

  const { layout, choose } = useIssueLayout(requestedLayout, () => {
    onSearch({ layout: undefined }, true);
  });

  function changeFilters(patch: typeof filters) {
    onSearch(patch, true);
  }

  const search = useUrlIssueSearch(filters.q, changeFilters);

  const page = useProjectIssues(
    { project: projectKey, view, layout, ...filters },
    controls,
    trackersOnly,
    inProject,
  );

  const { project, selection } = page;

  const issueDescription = project
    ? `Every issue in ${project.name}, grouped by state.`
    : "Every issue and tracker in the projects you can see.";

  return (
    <>
      <ProjectPageHeader
        current="Issues"
        title={trackersOnly ? "Trackers" : "Issues"}
        linkedInitiativeId={page.linkedInitiativeId}
        width="full"
        description={trackersOnly ? undefined : issueDescription}
        actions={
          <NewIssueAction
            canCreate={page.canCreate}
            open={controls.creating !== null}
            onOpenChange={controls.handleCreatingChange}
            projects={inProject && project ? [project] : page.editable}
            projectKey={project?.key ?? null}
            stateId={controls.creating?.stateId}
            tracker={trackersOnly}
          />
        }
      />
      <div className="flex flex-col gap-4">
        {page.readOnly && project ? (
          <ReadOnlyNote names={[project.name]} />
        ) : null}
        <ProjectIssuesSection
          page={page}
          controls={controls}
          search={search}
          onChange={changeFilters}
          before={
            "projects" in selection ? (
              <>
                {inProject ? null : (
                  <ProjectSelect
                    selection={selection}
                    allowAll
                    onSelect={(next) => {
                      onSearch({ project: next });
                    }}
                  />
                )}
                {page.applied.hasEvidence === undefined ? null : (
                  <EvidenceFilterChip
                    hasEvidence={page.applied.hasEvidence}
                    onRemove={() => {
                      changeFilters({ hasEvidence: undefined });
                    }}
                  />
                )}
              </>
            ) : null
          }
          layout={layout}
          onLayoutChange={choose}
          onViewChange={(next) => {
            onSearch({ view: next });
          }}
        />
      </div>
    </>
  );
}
