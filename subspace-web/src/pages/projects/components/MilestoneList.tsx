import { DateText } from "@/components/patterns/DateText.tsx";
import { StatusLozenge } from "@/components/patterns/StatusLozenge.tsx";

import type { TimelineLayout } from "@/pages/projects/timeline.ts";

export interface MilestoneListProps {
  readonly layout: TimelineLayout;
}

const item = "flex items-baseline gap-2 border-b border-line py-2 text-[13px]";

/** Every milestone in date order, then those without a date. */
export function MilestoneList({ layout }: MilestoneListProps) {
  return (
    <ul className="grid grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-x-6">
      {layout.marks.map((mark) => (
        <li key={mark.id} className={item}>
          <b className="font-semibold text-strong">{mark.code}</b>
          <span className="min-w-0 flex-1">
            {mark.name}
            {mark.next ? (
              <>
                {" "}
                <StatusLozenge kind="milestone" value="next" />
              </>
            ) : null}
            {!mark.next && mark.done ? (
              <>
                {" "}
                <StatusLozenge kind="milestone" value="done" />
              </>
            ) : null}
          </span>
          <span className="text-right whitespace-nowrap text-muted-foreground">
            <DateText value={mark.date} />
          </span>
        </li>
      ))}
      {layout.undated.map((milestone) => (
        <li key={milestone.id} className={item}>
          <b className="font-semibold text-strong">{milestone.code}</b>
          <span className="min-w-0 flex-1">{milestone.name}</span>
          <span className="text-right whitespace-nowrap text-muted-foreground">
            No date
          </span>
        </li>
      ))}
    </ul>
  );
}
