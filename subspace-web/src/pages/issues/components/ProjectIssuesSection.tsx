import { ProjectBoard } from "./board/ProjectBoard.tsx";
import { ProjectTabs } from "./board/ProjectTabs.tsx";
import { IssueListSection } from "./list/IssueListSection.tsx";
import { ProjectProblem } from "./list/ProjectProblem.tsx";
import { ProjectSwitcher } from "./list/ProjectSwitcher.tsx";
import { RowPreviewsContext } from "./preview/preview-context.ts";
import { usePreviewGuards } from "./preview/use-preview-guards.ts";

import type { ProjectBoardProps } from "./board/ProjectBoard.tsx";
import type { IssueLayout } from "@/lib/issue-layout.ts";
import type { ListControls } from "@/pages/issues/use-list-controls.ts";
import type { ProjectIssues } from "@/pages/issues/use-project-issues.ts";

export interface ProjectIssuesSectionProps {
  readonly page: ProjectIssues;
  readonly controls: ListControls;
  readonly layout: IssueLayout;
  readonly onLayoutChange: (layout: IssueLayout) => void;
  /** Opens New issue in a board column's state. */
  readonly onCreateIn: ProjectBoardProps["onCreate"];
}

/**
 * The project issues page under its header: the toolbar with the views
 * and List | Board, the filters, and the list or the board. Both show the
 * issue preview on hover and keyboard focus.
 */
export function ProjectIssuesSection({
  page,
  controls,
  layout,
  onLayoutChange,
  onCreateIn,
}: ProjectIssuesSectionProps) {
  const { project } = page;

  usePreviewGuards();

  const problem = (
    <ProjectProblem
      loading={page.loadingDirectory}
      error={page.directoryError}
      noProjects={page.noProjects}
      missing={page.missing}
      onRetry={page.handleRetry}
    />
  );

  const board =
    layout === "board" ? (
      <ProjectBoard page={page} controls={controls} onCreate={onCreateIn} />
    ) : undefined;

  return (
    <RowPreviewsContext value>
      <IssueListSection
        controls={controls}
        list={page.list}
        tabs={
          <ProjectTabs
            view={page.view}
            layout={layout}
            onLayoutChange={onLayoutChange}
          />
        }
        before={
          page.loadingDirectory ? null : (
            <ProjectSwitcher
              projects={page.projects}
              current={project?.key ?? null}
            />
          )
        }
        searchPlaceholder={project ? `Search ${project.name}` : "Search issues"}
        fields={page.fields}
        applied={page.applied}
        ownerProjects={page.ownerProjects}
        instead={project ? board : problem}
        what="project"
        loadingLabel="Loading issues"
        skeletonRows={8}
        emptyText={page.emptyText}
        onRetry={page.handleRetry}
      />
    </RowPreviewsContext>
  );
}
