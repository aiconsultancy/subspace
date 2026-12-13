import { getRouteApi } from "@tanstack/react-router";

import { PageHeader } from "@/components/patterns/PageHeader.tsx";

import { NewIssueAction } from "./components/NewIssueAction.tsx";
import { ProjectIssuesSection } from "./components/ProjectIssuesSection.tsx";
import { EvidenceFilterChip } from "./components/list/EvidenceFilterChip.tsx";
import { ProjectSelect } from "@/pages/projects/ProjectSelect.tsx";
import { ReadOnlyNote } from "./components/list/ReadOnlyNote.tsx";
import { useIssueLayout } from "./use-issue-layout.ts";
import { useListControls, useUrlIssueSearch } from "./use-list-controls.ts";
import { useProjectIssues } from "./use-project-issues.ts";

const route = getRouteApi("/_shell/issues/");

/**
 * A project's issues, as a list grouped by state or as a board. Both use the
 * page's full width, so the toolbar (views, layout switch, project, search and
 * filters) stays put when the layout changes.
 */
export function IssuesPage() {
  const {
    project: projectKey,
    view,
    layout: requestedLayout,
    ...filters
  } = route.useSearch();

  const navigate = route.useNavigate();
  const controls = useListControls();

  function changeFilters(patch: typeof filters) {
    void navigate({
      search: (previous) => ({ ...previous, ...patch }),
      replace: true,
    });
  }

  const search = useUrlIssueSearch(filters.q, changeFilters);

  const page = useProjectIssues(
    { project: projectKey, view },
    filters,
    controls,
  );

  const { layout, choose } = useIssueLayout(requestedLayout);
  const { project, selection } = page;

  const description = project
    ? `Every issue in ${project.name}, grouped by state.`
    : "Every issue and tracker in the projects you can see.";

  return (
    <>
      <PageHeader
        title="Issues"
        width="full"
        description={description}
        actions={
          <NewIssueAction
            canCreate={page.canCreate}
            open={controls.creating !== null}
            onOpenChange={controls.handleCreatingChange}
            projects={page.editable}
            projectKey={project?.key ?? null}
            stateId={controls.creating?.stateId}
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
                <ProjectSelect
                  selection={selection}
                  allowAll
                  onSelect={(next) => {
                    void navigate({
                      search: (previous) => ({ ...previous, project: next }),
                    });
                  }}
                />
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
        />
      </div>
    </>
  );
}
