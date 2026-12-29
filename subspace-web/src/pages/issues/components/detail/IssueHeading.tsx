import { ProgressBar } from "@/components/patterns/ProgressBar.tsx";
import { TrackerChip } from "@/pages/issues/components/list/TrackerChip.tsx";

import { StateStepper } from "./StateStepper.tsx";

import type {
  IssueDetail,
  WorkflowState,
} from "@/integrations/issues/types.ts";

export interface IssueHeadingProps {
  readonly issue: IssueDetail;
  readonly states: readonly WorkflowState[] | undefined;
}

/** The title (with the Tracker chip), the line under it (key, then progress or state) and the workflow. */
export function IssueHeading({ issue, states }: IssueHeadingProps) {
  const { progress } = issue;
  const tracker = issue.type === "tracker";

  return (
    <div className="flex min-w-0 flex-col gap-4">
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
      <div className="flex flex-col gap-1.5">
        <StateStepper states={states} current={issue.state} />
        <p className="text-xs text-muted-foreground">
          {issue.type === "tracker"
            ? "A tracker’s state follows its sub-issues."
            : " "}
        </p>
      </div>
    </div>
  );
}
