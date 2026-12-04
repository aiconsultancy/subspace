import { cn } from "cn";

import { stepsFor } from "@/integrations/issues/workflow.ts";

import type {
  StateSummary,
  WorkflowState,
} from "@/integrations/issues/types.ts";

export interface StateStepperProps {
  readonly states: readonly WorkflowState[] | undefined;
  readonly current: StateSummary;
}

const bars = {
  past: "border-primary/45",
  current: "border-primary",
  later: "border-line",
} as const;

/** The workflow as steps, the issue's state marked; only that state without the workflow. */
export function StateStepper({ states, current }: StateStepperProps) {
  const steps = stepsFor(states, current);

  return (
    <ol aria-label="State" className="grid auto-cols-fr grid-flow-col gap-1.5">
      {steps.map((step) => (
        <li
          key={step.id}
          aria-current={step.status === "current" ? "step" : undefined}
          className={cn(
            "border-t-[3px] pt-1.5 text-xs break-words",
            bars[step.status],
            step.status === "current"
              ? "font-semibold text-foreground"
              : "text-muted-foreground",
          )}
        >
          {step.name}
        </li>
      ))}
    </ol>
  );
}
