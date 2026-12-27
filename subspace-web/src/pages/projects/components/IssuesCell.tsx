import { ProgressBar } from "@/components/patterns/ProgressBar.tsx";

import type { ProjectProgress } from "@/integrations/projects/types.ts";

/** One row's issue counts: still loading, failed, or loaded. */
export type RowProgress =
  | { readonly state: "loading" }
  | { readonly state: "failed" }
  | { readonly state: "loaded"; readonly progress: ProjectProgress };

export interface IssuesCellProps {
  /** The project's name, for the bar's accessible name. */
  readonly name: string;
  readonly row: RowProgress;
}

/** A project's issue progress in the projects table: a bar and "3 of 5 done". */
export function IssuesCell({ name, row }: IssuesCellProps) {
  if (row.state === "loading")
    return (
      <>
        <span aria-hidden="true" className="text-muted-foreground">
          …
        </span>
        <span className="sr-only">Loading</span>
      </>
    );

  if (row.state === "failed")
    return (
      <span className="text-xs text-muted-foreground">Issues unavailable</span>
    );

  if (row.progress.total === 0)
    return <span className="text-xs text-muted-foreground">No issues</span>;

  return (
    <span className="flex items-center gap-2 @min-projects-table:flex-col @min-projects-table:items-start @min-projects-table:gap-1">
      <span className="flex w-[90px] shrink-0">
        <ProgressBar
          done={row.progress.done}
          total={row.progress.total}
          label={`${name} issues done`}
          size="fill"
          caption="none"
        />
      </span>
      <span className="text-xs text-muted-foreground @max-projects-table:whitespace-nowrap">
        {row.progress.done} of {row.progress.total} done
      </span>
    </span>
  );
}
