import { panelClass } from "@/components/patterns/classes.ts";
import { DateText } from "@/components/patterns/DateText.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { layoutTimeline, localToday } from "@/pages/projects/timeline.ts";

import { MilestoneList } from "./MilestoneList.tsx";
import { OverviewRetry } from "./OverviewRetry.tsx";
import { TimelineDrawing } from "./TimelineDrawing.tsx";

import type { Milestone } from "@/integrations/milestones/types.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type { OverviewQuery } from "./OverviewRetry.tsx";

export interface TimelinePanelProps {
  readonly project: Project;
  readonly query: OverviewQuery<Milestone>;
}

/**
 * The project's milestones on a timeline with today marked (today is the
 * browser's date), and a list of them under it.
 */
export function TimelinePanel({ project, query }: TimelinePanelProps) {
  const milestones = query.data;

  const layout =
    milestones === undefined
      ? null
      : layoutTimeline({
          start: project.startDate,
          target: project.targetDate,
          today: localToday(),
          milestones,
        });

  return (
    <section
      aria-labelledby="timeline-heading"
      className={`${panelClass} mb-4`}
    >
      <OverviewRetry query={query} subject="milestones">
        Timeline
        {layout === null ? null : (
          <span className="font-normal text-muted-foreground">
            {" "}
            <DateText value={layout.from} /> to <DateText value={layout.to} />
          </span>
        )}
      </OverviewRetry>
      {layout === null ? null : (
        <>
          <TimelineDrawing layout={layout} />
          <MilestoneList layout={layout} />
        </>
      )}
      {query.isPending ? (
        <Skeleton variant="block" height={118} label="Loading the timeline" />
      ) : null}
      {layout === null && milestones !== undefined ? (
        <p className="text-[13px] text-muted-foreground">
          {milestones.length > 0
            ? "None of this project’s milestones has a target date yet."
            : "No milestones yet."}
        </p>
      ) : null}
    </section>
  );
}
