import { useId, useState } from "react";
import { cn } from "cn";

import { FiltersButton } from "./FiltersButton.tsx";

import type { ReactNode } from "react";

export interface FoldingFiltersProps {
  /** Filters set, for the button's badge. */
  readonly count: number;
  readonly onClear: () => void;
  /** The filters. */
  readonly children: ReactNode;
  /** The search, which always shows. */
  readonly search?: ReactNode;
  /** A line about the filters, which folds with them. */
  readonly notice?: ReactNode;
  readonly className?: string;
}

/**
 * Filters that show in a row where there is room, and fold behind one Filters
 * button where there is not. It goes by the width of the `@container` around
 * it, in CSS alone, so a page never shows one layout and then the other. The
 * search moves below the filters while they are open, so that focus follows
 * the order on the screen.
 */
export function FoldingFilters({
  count,
  onClear,
  children,
  search,
  notice = null,
  className,
}: FoldingFiltersProps) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const folded = !open && "@max-filters:hidden";

  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-2 @max-filters:w-full",
        className,
      )}
    >
      <FiltersButton
        className="@min-filters:hidden"
        controls={id}
        open={open}
        onToggle={() => {
          setOpen(!open);
        }}
        count={count}
        onClear={onClear}
      />
      <div
        id={id}
        className={cn(
          "flex w-full flex-wrap items-center gap-2 rounded-lg border border-line bg-card p-3 @min-filters:contents",
          folded,
        )}
      >
        {children}
      </div>
      {search}
      {notice === null ? null : (
        <div
          className={cn(
            "flex w-full flex-wrap items-center gap-2 text-sm text-muted-foreground",
            folded,
          )}
        >
          {notice}
        </div>
      )}
    </div>
  );
}
