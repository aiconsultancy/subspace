import { Markdown } from "@/components/content/index.ts";
import {
  publishedLine,
  reportDateHeading,
  withoutNameHeading,
} from "@/pages/projects/daily-update-view.ts";

import type { DailyUpdate } from "@/integrations/initiatives/types.ts";
import type { Ref } from "react";

export interface DailyUpdateEntryProps {
  readonly update: DailyUpdate;
  readonly initiativeName: string;
  /** Open at first (the newest); the person folds and unfolds each freely. */
  readonly open: boolean;
  readonly summaryRef: Ref<HTMLElement>;
}

/** One briefing: a native disclosure with its date, published time and Markdown. */
export function DailyUpdateEntry({
  update,
  initiativeName,
  open,
  summaryRef,
}: DailyUpdateEntryProps) {
  return (
    <li className="border-t border-line">
      <details open={open} className="group">
        <summary
          ref={summaryRef}
          className="grid cursor-pointer list-none grid-cols-[16px_minmax(0,1fr)] items-center gap-x-3 px-4 py-3 hover:bg-accent/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring sm:grid-cols-[16px_minmax(0,1fr)_auto] sm:px-6 [&::-webkit-details-marker]:hidden"
        >
          <svg
            aria-hidden="true"
            width="16"
            height="16"
            viewBox="0 0 16 16"
            className="transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none"
          >
            <path
              d="M6 3.5l4.5 4.5L6 12.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <h3 className="text-sm font-semibold text-strong">
            <time dateTime={update.reportDate}>
              {reportDateHeading(update.reportDate)}
            </time>
          </h3>
          <time
            dateTime={update.publishedAt}
            className="col-start-2 text-xs whitespace-nowrap text-muted-foreground tabular-nums sm:col-start-auto"
          >
            {publishedLine(update.reportDate, update.publishedAt)}
          </time>
        </summary>
        <div className="px-4 pb-4 pl-9 sm:px-6 sm:pl-11">
          <Markdown source={withoutNameHeading(update.body, initiativeName)} />
        </div>
      </details>
    </li>
  );
}
