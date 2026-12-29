import { Suspense, lazy } from "react";

import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { ProjectSelectionProblem } from "@/pages/projects/ProjectSelectionProblem.tsx";

import { ProjectTabs } from "./board/ProjectTabs.tsx";
import { IssueListSection } from "./list/IssueListSection.tsx";
import { ReadOnlyNote } from "./list/ReadOnlyNote.tsx";
import { usePreviewGuards } from "./preview/use-preview-guards.ts";

import type { IssueView } from "@/pages/issues/query.ts";
import type { IssueLayout } from "@/lib/issue-layout.ts";
import type { ProjectIssues } from "@/pages/issues/use-project-issues.ts";
import type { IssueListSectionProps } from "./list/IssueListSection.tsx";

/* The board loads the first time someone opens it. */
const IssueBoard = lazy(async () => {
  const module = await import("./board/IssueBoard.tsx");

  return { default: module.IssueBoard };
});

export interface ProjectIssuesSectionProps extends Pick<
  IssueListSectionProps,
  "controls" | "search" | "onChange" | "before"
> {
  readonly page: ProjectIssues;
  readonly layout: IssueLayout;
  readonly onViewChange: (view: IssueView) => void;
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
  search,
  onChange,
  layout,
  before,
  onLayoutChange,
  onViewChange,
}: ProjectIssuesSectionProps) {
  const { project } = page;

  usePreviewGuards();

  const problem =
    page.selection.status === "all" ? undefined : (
      <ProjectSelectionProblem
        selection={page.selection}
        loading={<Skeleton variant="rows" count={8} label="Loading issues" />}
        onRetry={page.handleRetry}
      />
    );

  const board =
    project && layout === "board" ? (
      <Suspense
        fallback={
          <Skeleton variant="cards" count={6} label="Loading the board" />
        }
      >
        <IssueBoard page={page} controls={controls} />
      </Suspense>
    ) : undefined;

  return (
    <div className="flex flex-col gap-4">
      {page.readOnly && project ? (
        <ReadOnlyNote names={[project.name]} />
      ) : null}
      <IssueListSection
        controls={controls}
        list={page.list}
        tabs={
          <ProjectTabs
            view={page.view}
            onViewChange={onViewChange}
            layout={layout}
            canUseBoard={!page.all}
            onLayoutChange={onLayoutChange}
          />
        }
        before={before}
        search={search}
        searchPlaceholder={project ? `Search ${project.name}` : "Search issues"}
        fields={page.fields}
        trackersOnly={page.trackersOnly}
        hideSubIssuesToggle={page.trackersOnly && board !== undefined}
        filters={page.applied}
        onChange={onChange}
        filtered={page.filtered}
        peopleProjects={page.peopleProjects}
        instead={project || page.all ? board : problem}
        what="project"
        loadingLabel="Loading issues"
        skeletonRows={8}
        emptyText={page.emptyText}
        onRetry={page.handleRetry}
      />
    </div>
  );
}
