import { Suspense, lazy } from "react";

import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { ProjectSelectionProblem } from "@/pages/projects/ProjectSelectionProblem.tsx";

import { ProjectTabs } from "./board/ProjectTabs.tsx";
import { IssueListSection } from "./list/IssueListSection.tsx";
import { usePreviewGuards } from "./preview/use-preview-guards.ts";

import type { IssueLayout } from "@/lib/issue-layout.ts";
import type { IssueFilters } from "@/pages/issues/filters.ts";
import type { ReactNode } from "react";
import type { ListControls } from "@/pages/issues/use-list-controls.ts";
import type { ProjectIssues } from "@/pages/issues/use-project-issues.ts";

/* The board loads the first time someone opens it. */
const IssueBoard = lazy(async () => {
  const module = await import("./board/IssueBoard.tsx");

  return { default: module.IssueBoard };
});

export interface ProjectIssuesSectionProps {
  readonly page: ProjectIssues;
  readonly controls: ListControls;
  readonly onChange: (patch: IssueFilters) => void;
  readonly layout: IssueLayout;
  readonly before?: ReactNode;
  readonly onLayoutChange: (layout: IssueLayout) => void;
}

/**
 * The project issues page under its header: the toolbar with the views
 * and List | Board, the filters, and the list or the board. Both show the
 * issue preview on hover and keyboard focus.
 */
export function ProjectIssuesSection({
  page,
  controls,
  onChange,
  layout,
  before,
  onLayoutChange,
}: ProjectIssuesSectionProps) {
  const { project } = page;

  usePreviewGuards();

  const problem = (
    <ProjectSelectionProblem
      selection={page.selection}
      loading={<Skeleton variant="rows" count={8} label="Loading issues" />}
      onRetry={page.handleRetry}
    />
  );

  const board =
    layout === "board" ? (
      <Suspense
        fallback={
          <Skeleton variant="cards" count={6} label="Loading the board" />
        }
      >
        <IssueBoard page={page} controls={controls} />
      </Suspense>
    ) : undefined;

  return (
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
      before={before}
      searchPlaceholder={project ? `Search ${project.name}` : "Search issues"}
      fields={page.fields}
      filters={page.applied}
      onChange={onChange}
      filtered={page.filtered}
      ownerProjects={page.ownerProjects}
      instead={project ? board : problem}
      what="project"
      loadingLabel="Loading issues"
      skeletonRows={8}
      emptyText={page.emptyText}
      onRetry={page.handleRetry}
    />
  );
}
