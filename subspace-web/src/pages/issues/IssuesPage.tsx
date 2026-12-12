import { getRouteApi } from "@tanstack/react-router";

import { PageHeader } from "@/components/patterns/PageHeader.tsx";

import { NewIssueAction } from "./components/NewIssueAction.tsx";
import { ProjectIssuesSection } from "./components/ProjectIssuesSection.tsx";
import { EvidenceFilterChip } from "./components/list/EvidenceFilterChip.tsx";
import { ProjectSelect } from "@/pages/projects/ProjectSelect.tsx";
import { ReadOnlyNote } from "./components/list/ReadOnlyNote.tsx";
import { useIssueLayout } from "./use-issue-layout.ts";
import { useListControls } from "./use-list-controls.ts";
import { useProjectIssues } from "./use-project-issues.ts";

import type { ListControls } from "./use-list-controls.ts";

const route = getRouteApi("/_shell/issues/");

/**
 * A project's issues, as a list grouped by state or as a board. Both use the
 * page's full width, so the toolbar (views, layout switch, project, search and
 * filters) stays put when the layout changes.
 */
export function IssuesPage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const localControls = useListControls();

  const controls: ListControls = {
    ...localControls,
    filters: { ...localControls.filters, type: search.type ?? "" },
    handleFiltersChange: (next) => {
      localControls.handleFiltersChange({ ...next, type: "" });
      const type = next.type === "" ? undefined : next.type;

      if (type !== search.type)
        void navigate({ search: (previous) => ({ ...previous, type }) });
    },
  };

  const page = useProjectIssues(search, controls);
  const { layout, choose } = useIssueLayout(search.layout);
  const { project, selection } = page;

  return (
    <>
      <PageHeader
        title="Issues"
        width="full"
        description={
          project
            ? `Every issue in ${project.name}, grouped by state.`
            : "Every issue and tracker in a project, grouped by state."
        }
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
          before={
            "projects" in selection ? (
              <>
                <ProjectSelect
                  selection={selection}
                  onSelect={(next) => {
                    void navigate({
                      search: (previous) => ({ ...previous, project: next }),
                    });
                  }}
                />
                {search.hasEvidence === undefined ? null : (
                  <EvidenceFilterChip
                    hasEvidence={search.hasEvidence}
                    onRemove={() => {
                      void navigate({
                        search: (previous) => ({
                          ...previous,
                          hasEvidence: undefined,
                        }),
                      });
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
