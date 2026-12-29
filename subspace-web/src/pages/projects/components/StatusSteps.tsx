import { cn } from "cn";

import { projectSteps } from "@/pages/projects/project-status.ts";

import type { ProjectStatus } from "@/integrations/projects/types.ts";

export interface StatusStepsProps {
  readonly status: ProjectStatus;
}

/** Backlog → Planned → Started → Completed, with the project's place marked. */
export function StatusSteps({ status }: StatusStepsProps) {
  const steps = projectSteps(status);

  return (
    <ol
      aria-label="Status"
      className="mb-4 grid auto-cols-fr grid-flow-col gap-2"
    >
      {steps.map((step) => (
        <li
          key={step.id}
          aria-current={step.current ? "step" : undefined}
          className={cn(
            "border-t-[3px] pt-1.5 text-xs break-words",
            step.past && "border-primary/45",
            step.current && "border-primary font-semibold text-strong",
            !step.past && !step.current && "border-line text-muted-foreground",
          )}
        >
          {step.name}
        </li>
      ))}
    </ol>
  );
}
