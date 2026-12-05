import {
  panelClass,
  panelHeadingClass,
} from "@/components/patterns/classes.ts";
import { DateText } from "@/components/patterns/DateText.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { layoutTimeline, localToday } from "@/pages/projects/timeline.ts";

import { MilestoneList } from "./MilestoneList.tsx";
import { TimelineDrawing } from "./TimelineDrawing.tsx";

import type { Milestone } from "@/integrations/milestones/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

export interface TimelinePanelProps {
  readonly project: Project;
  /** Undefined while loading. */
  readonly milestones: readonly Milestone[] | undefined;
  readonly failed: boolean;
}

function emptyNote(
  milestones: readonly Milestone[] | undefined,
  failed: boolean,
) {
  if (failed)
    return "The milestones did not load. Reload the page to try again.";

  if (milestones !== undefined && milestones.length > 0)
    return "None of this project’s milestones has a target date yet.";

  return "No milestones yet.";
}

/**
 * The project's milestones on a timeline with today marked (today is the
 * browser's date), and a list of them under it.
 */
export function TimelinePanel({
  project,
  milestones,
  failed,
}: TimelinePanelProps) {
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
      <h3 id="timeline-heading" className={`${panelHeadingClass} mb-3`}>
        Timeline
        {layout === null ? null : (
          <span className="font-normal text-muted-foreground">
            {" "}
            <DateText value={layout.from} /> to <DateText value={layout.to} />
          </span>
        )}
      </h3>
      {layout === null ? null : (
        <>
          <TimelineDrawing layout={layout} />
          <MilestoneList layout={layout} />
        </>
      )}
      {layout === null && milestones === undefined && !failed ? (
        <Skeleton variant="block" height={118} label="Loading the timeline" />
      ) : null}
      {layout === null && (milestones !== undefined || failed) ? (
        <p className="text-[13px] text-muted-foreground">
          {emptyNote(milestones, failed)}
        </p>
      ) : null}
    </section>
  );
}
