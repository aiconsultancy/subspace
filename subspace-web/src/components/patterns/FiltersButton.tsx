import { useRef } from "react";

import { Button } from "@/components/ui/button.tsx";

export interface FiltersButtonProps {
  /** The id of the element that holds the filters. */
  readonly controls: string;
  readonly open: boolean;
  readonly onToggle: () => void;
  /** Filters set, for the badge; not those that show beside the button. */
  readonly count: number;
  /** Left out while the open filters offer it themselves. */
  readonly onClear?: (() => void) | undefined;
  readonly className?: string;
}

/**
 * Shows and hides a list's filters, and says how many are set while they are
 * out of sight. Where its `@container` is narrow it also clears them, so that
 * nobody has to open them first.
 */
export function FiltersButton({
  controls,
  open,
  onToggle,
  count,
  onClear,
  className = "",
}: FiltersButtonProps) {
  const toggle = useRef<HTMLButtonElement>(null);

  return (
    <div className={`flex items-center gap-2 ${className}`}>
      <Button
        ref={toggle}
        type="button"
        variant="outline"
        size="sm"
        aria-controls={controls}
        aria-expanded={open}
        onClick={onToggle}
      >
        Filters
        {count > 0 ? (
          <span className="inline-flex min-w-4.5 items-center justify-center rounded-full bg-primary px-1 text-[11px] pointer-coarse:text-xs leading-4.5 text-primary-foreground tabular-nums">
            {count}
          </span>
        ) : null}
      </Button>
      {count > 0 && onClear ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label="Clear all filters"
          className="@min-filters:hidden"
          onClick={() => {
            // This button goes with the last filter, so its focus moves first.
            toggle.current?.focus();
            onClear();
          }}
        >
          Clear
        </Button>
      ) : null}
    </div>
  );
}
