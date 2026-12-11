import { cn } from "cn";
import { useId } from "react";

import { panelClass, panelHeadingClass } from "./classes.ts";

import type { ReactNode } from "react";

export interface PanelProps {
  /** The panel's `h3` heading; it also names the panel. */
  readonly title?: string;
  /** Muted text after the title, such as "2 of 5 done". */
  readonly count?: string | undefined;
  /** The panel's name when it has no title. */
  readonly label?: string;
  readonly className?: string;
  readonly children?: ReactNode;
}

/**
 * A bordered section of a page: the one panel style for issues, projects,
 * documents, decisions and administration (see `classes.ts`). Children
 * stack with a 12 px gap under the optional heading.
 *
 * ```tsx
 * <Panel title="To-dos" count="2 of 5 done">…</Panel>
 * <Panel label="Description">…</Panel>
 * ```
 */
export function Panel({
  title,
  count,
  label,
  className,
  children,
}: PanelProps) {
  const id = useId();

  return (
    <section
      aria-label={label}
      aria-labelledby={title === undefined ? undefined : id}
      className={cn(panelClass, "flex min-w-0 flex-col gap-3", className)}
    >
      {title === undefined ? null : (
        <h3
          id={id}
          className={cn(panelHeadingClass, "flex items-baseline gap-2")}
        >
          {title}
          {count === undefined ? null : (
            <span className="text-[13px] font-normal text-muted-foreground">
              {count}
            </span>
          )}
        </h3>
      )}
      {children}
    </section>
  );
}
