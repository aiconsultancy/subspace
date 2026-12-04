import { ProgressBar } from "@/components/patterns/ProgressBar.tsx";
import { TrackerChip } from "@/pages/issues/components/list/TrackerChip.tsx";

import type { IssueDetail } from "@/integrations/issues/types.ts";

/** The title (with the Tracker chip) and the line under it: key, then progress or state. */
export function IssueHeading({ issue }: { readonly issue: IssueDetail }) {
  const { progress } = issue;
  const tracker = issue.type === "tracker";

  return (
    <div className="flex flex-col gap-1.5">
      <h2 className="flex flex-wrap items-center gap-2 text-[26px] leading-tight font-semibold text-strong">
        {issue.title}
        {tracker ? <TrackerChip /> : null}
      </h2>
      <p className="flex flex-wrap items-center gap-1.5 text-[13px] text-muted-foreground">
        <span>{`${issue.identifier} · `}</span>
        {tracker && progress !== null && progress.total > 0 ? (
          <ProgressBar
            done={progress.done}
            total={progress.total}
            label="Sub-issues done"
            caption="long"
          />
        ) : (
          <span>{issue.state.name}</span>
        )}
      </p>
    </div>
  );
}
