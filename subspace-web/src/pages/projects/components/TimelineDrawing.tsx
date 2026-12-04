import { cn } from "cn";

import type { TimelineLayout } from "@/pages/projects/timeline.ts";

export interface TimelineDrawingProps {
  readonly layout: TimelineLayout;
}

/**
 * The timeline to scale: the axis, the part already behind us, a dashed
 * "Today" marker, a dot per dated milestone with its code above, and month
 * ticks below. Decorative: the milestone list under it carries the facts.
 */
export function TimelineDrawing({ layout }: TimelineDrawingProps) {
  return (
    <div aria-hidden="true" className="relative mx-2 mb-2 h-[118px]">
      <div className="absolute inset-x-0 top-[62px] h-[3px] rounded-full bg-primary/25" />
      <div
        className="absolute top-[62px] left-0 h-[3px] rounded-full bg-primary"
        style={{ width: `${layout.elapsed}%` }}
      />
      {layout.today === null ? null : (
        <div
          className="absolute top-0 h-[78px] -translate-x-1/2"
          style={{ left: `${layout.today}%` }}
        >
          <span className="block text-[11px] text-muted-foreground">Today</span>
          <span className="mx-auto block h-[60px] w-0 border-l border-dashed border-foreground/60" />
        </div>
      )}
      {layout.marks.map((mark) => (
        <div
          key={mark.id}
          className="absolute top-[28px] flex -translate-x-1/2 flex-col items-center"
          style={{ left: `${mark.at}%` }}
        >
          <span className="mb-1.5 text-xs font-semibold text-strong max-[480px]:invisible">
            {mark.code}
          </span>
          <span
            className={cn(
              "size-3 rounded-full border-2",
              mark.next && "border-warning bg-warning",
              !mark.next && mark.last && "border-primary bg-primary",
              !mark.next && !mark.last && "border-primary bg-background",
            )}
          />
        </div>
      ))}
      {layout.ticks.map((tick) => (
        <span
          key={tick.date}
          className="absolute top-[86px] -translate-x-1/2 text-xs text-muted-foreground"
          style={{ left: `${tick.at}%` }}
        >
          {tick.label}
        </span>
      ))}
    </div>
  );
}
