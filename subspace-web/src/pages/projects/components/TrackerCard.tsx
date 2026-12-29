import { Link } from "@tanstack/react-router";

import { ProgressBar } from "@/components/patterns/ProgressBar.tsx";
import { trackerCardTitle } from "@/pages/projects/tracker-title.ts";

import type { IssueSummary } from "@/integrations/issues/types.ts";

export interface TrackerCardProps {
  readonly tracker: IssueSummary;
  readonly projectName: string;
}

/** One tracker on the overview: key, state, a short title and sub-issue progress. */
export function TrackerCard({ tracker, projectName }: TrackerCardProps) {
  const title = trackerCardTitle(tracker.title, projectName);
  const { progress } = tracker;

  return (
    <Link
      to="/issues/$issueKey"
      params={{ issueKey: tracker.identifier }}
      search={{ project: tracker.projectKey }}
      title={title === tracker.title ? undefined : tracker.title}
      className="flex min-h-24 min-w-0 w-full flex-col wrap-anywhere gap-1.5 rounded-lg border border-line bg-background p-4 hover:border-foreground/40 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
    >
      <span className="flex justify-between gap-2 text-xs text-muted-foreground">
        <span>{tracker.identifier}</span>
        <span>{tracker.state.name}</span>
      </span>
      <span className="font-semibold text-strong">{title}</span>
      {progress === null ? null : (
        <ProgressBar
          done={progress.done}
          total={progress.total}
          label="Sub-issues done"
          caption="long"
        />
      )}
    </Link>
  );
}
