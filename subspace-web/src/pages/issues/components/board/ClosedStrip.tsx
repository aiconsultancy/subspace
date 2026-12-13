import { StateIcon } from "@/components/patterns/StateIcon.tsx";
import { Button } from "@/components/ui/button.tsx";

import type { ClosedCount } from "@/pages/issues/board.ts";

export interface ClosedStripProps {
  readonly closed: readonly ClosedCount[];
  /** The closed states show as columns. */
  readonly shown: boolean;
  readonly onToggle: () => void;
}

/**
 * Under the board: the cancelled and duplicate states with their counts,
 * and the control that shows them as columns (or folds them back).
 */
export function ClosedStrip({ closed, shown, onToggle }: ClosedStripProps) {
  return (
    <section
      aria-label="Closed"
      className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-line px-3.5 py-2 text-[13px] text-muted-foreground"
    >
      <h2 className="text-[13px] font-semibold text-strong">Closed</h2>
      <ul className="m-0 flex list-none flex-wrap items-center gap-x-4 gap-y-1 p-0">
        {closed.map(({ state, count }) => (
          <li key={state.id} className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className="flex">
              <StateIcon type={state.type} name={state.name} />
            </span>
            {state.name}
            <span className="tabular-nums">{count}</span>
          </li>
        ))}
      </ul>
      <Button
        variant="ghost"
        size="sm"
        aria-expanded={shown}
        onClick={onToggle}
        className="ml-auto text-link hover:text-link-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
      >
        {shown ? "Hide closed columns" : "Show closed columns"}
      </Button>
    </section>
  );
}
