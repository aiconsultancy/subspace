import { cn } from "cn";
import { useId, useState } from "react";

import { useOneColumn } from "@/lib/hooks/use-one-column.ts";

import { panelClass } from "./classes.ts";
import { Icon } from "./Icon.tsx";

import type { ReactNode, Ref } from "react";

export interface RecordPropertiesProps {
  /** The region's accessible name. */
  readonly label: string;
  /** What the folded line says beside its name. */
  readonly summary: string;
  readonly headingRef?: Ref<HTMLHeadingElement>;
  /** Shown whether or not the rest is folded. */
  readonly notice?: ReactNode;
  readonly children: ReactNode;
}

/**
 * A record's properties, for `RecordLayout`: beside its text on a wide page,
 * and one line above it on a narrow one. Folding only hides them, so an open
 * editor keeps what was typed. Once used, they stay open when a tablet turns.
 */
export function RecordProperties({
  label,
  summary,
  headingRef,
  notice,
  children,
}: RecordPropertiesProps) {
  const body = useId();
  const folds = useOneColumn();
  const [open, setOpen] = useState(false);
  const shown = open || !folds;

  return (
    <aside
      aria-label={label}
      className={cn(
        panelClass,
        "min-w-0",
        folds
          ? "py-1 sm:py-2"
          : "sticky top-20 col-start-2 row-span-2 row-start-1",
      )}
    >
      <h3
        ref={headingRef}
        tabIndex={-1}
        className="rounded-sm text-heading font-semibold text-strong outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
      >
        {folds ? (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={body}
            className="flex w-full items-center gap-2 rounded-sm text-left focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
            onClick={() => {
              setOpen(!open);
            }}
          >
            Properties
            <span className="min-w-0 flex-1 truncate text-[13px] font-normal text-muted-foreground">
              {summary}
            </span>
            <Icon
              name="chevronDown"
              size={14}
              className={cn("shrink-0", !open && "-rotate-90")}
            />
          </button>
        ) : (
          "Properties"
        )}
      </h3>
      {notice}
      <div
        id={body}
        hidden={!shown}
        className={cn("pt-3", folds && "pb-3")}
        onFocus={() => {
          setOpen(true);
        }}
      >
        {children}
      </div>
    </aside>
  );
}
