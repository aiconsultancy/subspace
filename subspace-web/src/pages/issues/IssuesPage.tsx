import { getRouteApi } from "@tanstack/react-router";

import { PageHeader } from "@/components/patterns/PageHeader.tsx";

import { NewIssueAction } from "./components/NewIssueAction.tsx";
import { IssueListSection } from "./components/list/IssueListSection.tsx";
import { ProjectProblem } from "./components/list/ProjectProblem.tsx";
import { ProjectSwitcher } from "./components/list/ProjectSwitcher.tsx";
import { ProjectViewTabs } from "./components/list/ProjectViewTabs.tsx";
import { ReadOnlyNote } from "./components/list/ReadOnlyNote.tsx";
import { useListControls } from "./use-list-controls.ts";
import { useProjectIssues } from "./use-project-issues.ts";

const route = getRouteApi("/_shell/issues/");

/** A project's issues, grouped by its workflow states. */
export function IssuesPage() {
  const search = route.useSearch();
  const controls = useListControls();
  const page = useProjectIssues(search, controls);
  const { project } = page;

  return (
    <>
      <PageHeader
        title="Issues"
        description={
          project
            ? `Every issue in ${project.name}, grouped by state.`
            : "Every issue and tracker in a project, grouped by state."
        }
        actions={
          <NewIssueAction
            canCreate={page.canCreate}
            open={controls.creating}
            onOpenChange={controls.handleCreatingChange}
            projects={page.editable}
            projectKey={project?.key ?? null}
          />
        }
      />
      <div className="flex flex-col gap-4">
        {page.readOnly && project ? (
          <ReadOnlyNote names={[project.name]} />
        ) : null}
        <IssueListSection
          controls={controls}
          list={page.list}
          tabs={<ProjectViewTabs current={page.view} />}
          before={
            page.loadingDirectory ? null : (
              <ProjectSwitcher
                projects={page.projects}
                current={project?.key ?? null}
              />
            )
          }
          searchPlaceholder={
            project ? `Search ${project.name}` : "Search issues"
          }
          fields={page.fields}
          applied={page.applied}
          ownerProjects={page.ownerProjects}
          instead={
            project ? undefined : (
              <ProjectProblem
                loading={page.loadingDirectory}
                error={page.directoryError}
                noProjects={page.noProjects}
                missing={page.missing}
                onRetry={page.handleRetry}
              />
            )
          }
          what="project"
          loadingLabel="Loading issues"
          skeletonRows={8}
          emptyText={page.emptyText}
          onRetry={page.handleRetry}
        />
      </div>
    </>
  );
}
