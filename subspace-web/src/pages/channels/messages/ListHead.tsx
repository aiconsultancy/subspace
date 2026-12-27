import { DayLine } from "./DayLine.tsx";
import { HistoryLine } from "./HistoryLine.tsx";

import type { HistoryLineProps } from "./HistoryLine.tsx";

export interface ListHeadProps extends HistoryLineProps {
  /** The day of the first row; null while there is none. */
  readonly firstDay: number | null;
}

/** What stands above the first row, in the room that `headHeight` leaves. */
export function ListHead({ older, onRetry, firstDay }: ListHeadProps) {
  return (
    <div className="absolute inset-x-1 top-0 md:inset-x-3">
      <p className="flex h-11 items-center justify-center gap-3 text-[13px] text-muted-foreground">
        <HistoryLine older={older} onRetry={onRetry} />
      </p>
      {firstDay === null ? null : <DayLine time={firstDay} />}
    </div>
  );
}
