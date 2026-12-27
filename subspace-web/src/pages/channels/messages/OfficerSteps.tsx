import { DateText } from "@/components/patterns/DateText.tsx";

import { StepMark } from "./StepMark.tsx";

import type { RequestStep } from "./request-steps.ts";
import type { StepMarkProps } from "./StepMark.tsx";

export interface OfficerStepsProps {
  /** Null when only one officer works on the request. */
  readonly name: string | null;
  readonly steps: readonly RequestStep[];
  /** How the last step went, in words and as a mark. */
  readonly label: string;
  readonly state: StepMarkProps["state"];
}

/** What one officer went through on a request, and where they stand. */
export function OfficerSteps({ name, steps, label, state }: OfficerStepsProps) {
  return (
    <div>
      {name === null ? null : (
        <p className="mt-1 font-semibold text-strong wrap-anywhere">{name}</p>
      )}
      <ol>
        {steps.map((step, index) => {
          const isLast = index === steps.length - 1;

          return (
            <li
              key={`${step.time} ${step.label}`}
              className="flex min-h-6.5 items-center gap-2"
            >
              <StepMark state={isLast ? state : "past"} />
              <span className="min-w-0 flex-1 wrap-anywhere">
                {isLast ? label : step.label}
              </span>
              <span className="shrink-0 font-mono text-xs text-muted-foreground">
                <DateText
                  value={new Date(step.time).toISOString()}
                  format="time"
                />
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
