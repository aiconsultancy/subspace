import { DateText } from "@/components/patterns/DateText.tsx";

import { RequestMark } from "./RequestMark.tsx";

import type { RequestState } from "./request-label.ts";
import type { RequestStep } from "./request-steps.ts";

export interface OfficerStepsProps {
  /** Null when only one officer works on the request. */
  readonly name: string | null;
  readonly steps: readonly RequestStep[];
  /** How the last step goes, in words and as a mark; those before it are done. */
  readonly label: string;
  readonly state: RequestState;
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
              <RequestMark state={isLast ? state : "done"} />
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
