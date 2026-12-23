import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";

import type { IssueSummary } from "@/integrations/issues/types.ts";

interface OrderButtonsProps {
  readonly issue: IssueSummary;
  readonly previous: IssueSummary | undefined;
  readonly next: IssueSummary | undefined;
  readonly pending: boolean;
  readonly onMove: (
    anchor: IssueSummary,
    direction: "up" | "down",
    button: HTMLButtonElement,
  ) => void;
}

/** Keep focus on the same button through a move, even at the end of the list. */
export function OrderButtons({
  issue,
  previous,
  next,
  pending,
  onMove,
}: OrderButtonsProps) {
  return (["up", "down"] as const).map((direction) => {
    const up = direction === "up";
    const anchor = up ? previous : next;
    const label = `Move ${issue.identifier} ${direction}`;

    return (
      <Button
        key={direction}
        variant="ghost"
        size="icon-sm"
        className="text-muted-foreground aria-disabled:opacity-35 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
        aria-label={label}
        title={label}
        aria-disabled={!anchor || pending}
        onClick={(event) => {
          if (anchor && !pending)
            onMove(anchor, direction, event.currentTarget);
        }}
      >
        <Icon name="chevronDown" className={up ? "rotate-180" : ""} />
      </Button>
    );
  });
}
