import { cn } from "cn";

import { StateIcon } from "@/components/patterns/StateIcon.tsx";

import { pullRequestState } from "./pull-request-state.ts";

import type { ResolvedRef } from "@/integrations/refs/types.ts";

export interface RefKindMarkProps {
  readonly target: ResolvedRef;
}

const glyphs = {
  decision:
    "M8 2v12M4 14h8M3 4.5h10M3 4.5L1.5 9h3zM13 4.5L11.5 9h3zM1.5 9a1.5 1.5 0 003 0M11.5 9a1.5 1.5 0 003 0",
  document: "M3.5 1.5h6l3 3v10h-9zM9.5 1.5v3h3M5.5 8h5M5.5 11h5",
  pullRequest:
    "M5.7 4a1.7 1.7 0 11-3.4 0 1.7 1.7 0 013.4 0zM5.7 12a1.7 1.7 0 11-3.4 0 1.7 1.7 0 013.4 0zM13.700 12a1.7 1.7 0 11-3.4 0 1.7 1.7 0 013.4 0zM4 5.700v4.600M12 10.300V6a2 2 0 00-2-2H8M9.500 2.300L7.700 4l1.800 1.700",
};

/**
 * The 12px mark before a key: the issue's state icon, scales for a
 * decision, a page for a document, a branch in its state's colour for a
 * pull request. Always decorative: the text beside it
 * says the same, and it never takes the pointer.
 */
export function RefKindMark({ target }: RefKindMarkProps) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "pointer-events-none inline-flex shrink-0 items-center",
        target.kind === "pullRequest" && pullRequestState(target).colour,
      )}
    >
      {target.kind === "issue" ? (
        <StateIcon type={target.stateType} name={target.stateName} size={12} />
      ) : (
        <svg
          width={12}
          height={12}
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.5}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d={glyphs[target.kind]} />
        </svg>
      )}
    </span>
  );
}
