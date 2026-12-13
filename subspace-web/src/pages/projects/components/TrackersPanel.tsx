import {
  panelClass,
  panelHeadingClass,
} from "@/components/patterns/classes.ts";
import { TrackerCard } from "./TrackerCard.tsx";

import type { IssueSummary } from "@/integrations/issues/types.ts";

export interface TrackersPanelProps {
  readonly projectName: string;
  /** Undefined while loading. */
  readonly trackers: readonly IssueSummary[] | undefined;
  readonly failed: boolean;
}

/** The project's trackers as cards; absent when there are none. */
export function TrackersPanel({
  projectName,
  trackers,
  failed,
}: TrackersPanelProps) {
  const shown = trackers ?? [];

  if (shown.length === 0 && !failed) return null;

  return (
    <section
      aria-labelledby="trackers-heading"
      className={`${panelClass} mb-4`}
    >
      <h3 id="trackers-heading" className={`${panelHeadingClass} mb-3`}>
        Trackers
      </h3>
      {shown.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">
          The trackers did not load. Reload the page to try again.
        </p>
      ) : (
        <ul className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,max(15rem,calc((100%_-_2.25rem)/4))),1fr))] gap-3">
          {shown.map((tracker) => (
            <li key={tracker.id} className="flex">
              <TrackerCard tracker={tracker} projectName={projectName} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
