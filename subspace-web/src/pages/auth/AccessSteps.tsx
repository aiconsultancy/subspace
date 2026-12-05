import { cn } from "cn";

import { signedInTitle } from "./sign-in-methods.ts";

import type { ProviderKind } from "@/lib/runtime-config.ts";

export interface AccessStepsProps {
  /** Who signed in: "Name (address)" or the name alone. */
  readonly who: string;
  /** How they signed in, when known. */
  readonly provider?: ProviderKind | null;
}

const marker =
  "flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold";

/** The three steps on the waiting page: signed in, waiting, start. */
export function AccessSteps({ who, provider }: AccessStepsProps) {
  return (
    <ol className="flex flex-col gap-4">
      <li className="flex gap-3">
        <span
          aria-hidden="true"
          className={cn(marker, "bg-success text-success-foreground")}
        >
          ✓
        </span>
        <span>
          <strong className="font-semibold text-strong">
            {signedInTitle(provider)}
            <span className="sr-only"> (done)</span>
          </strong>
          <span className="block text-[13px] text-muted-foreground">{who}</span>
        </span>
      </li>
      <li className="flex gap-3" aria-current="step">
        <span
          aria-hidden="true"
          className={cn(
            marker,
            "border-2 border-primary bg-warning text-warning-foreground",
          )}
        >
          2
        </span>
        <span>
          <strong className="font-semibold text-strong">
            Waiting for an administrator
          </strong>
          <span className="block text-[13px] text-muted-foreground">
            They choose your initiative and whether you can view or contribute.
          </span>
        </span>
      </li>
      <li className="flex gap-3">
        <span
          aria-hidden="true"
          className={cn(marker, "border border-line text-muted-foreground")}
        >
          3
        </span>
        <span>
          <strong className="font-semibold text-strong">
            Start using Subspace
          </strong>
          <span className="block text-[13px] text-muted-foreground">
            You’ll see your initiative’s issues, trackers, projects and
            decisions.
          </span>
        </span>
      </li>
    </ol>
  );
}
