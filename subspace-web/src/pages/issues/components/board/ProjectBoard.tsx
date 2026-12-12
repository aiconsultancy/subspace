import { Suspense, lazy } from "react";

import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { isFiltered } from "@/pages/issues/query.ts";

import type { StateSummary } from "@/integrations/issues/types.ts";
import type { ListControls } from "@/pages/issues/use-list-controls.ts";
import type { ProjectIssues } from "@/pages/issues/use-project-issues.ts";

/* The board loads the first time someone opens it. */
const IssueBoard = lazy(async () => {
  const module = await import("./IssueBoard.tsx");

  return { default: module.IssueBoard };
});

export interface ProjectBoardProps {
  readonly page: ProjectIssues;
  readonly controls: ListControls;
  /** Opens New issue in a state. */
  readonly onCreate: (state: StateSummary) => void;
}

/** The project issues page's board, from the same rows as its list; loaded on first use. */
export function ProjectBoard({ page, controls, onCreate }: ProjectBoardProps) {
  return (
    <Suspense
      fallback={
        <Skeleton variant="cards" count={6} label="Loading the board" />
      }
    >
      <IssueBoard
        items={page.list.items}
        parents={page.list.parents}
        states={page.states}
        statesLoading={page.statesLoading}
        view={page.view}
        showSubIssues={controls.subIssues}
        onShowSubIssues={() => {
          controls.setSubIssues(true);
        }}
        error={page.list.error}
        refreshFailed={page.list.refreshFailed}
        filtered={isFiltered(page.applied)}
        emptyText={page.emptyText}
        canMove={page.canCreate}
        onCreate={page.canCreate ? onCreate : null}
        onRetry={page.handleRetry}
      />
    </Suspense>
  );
}
