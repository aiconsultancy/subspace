import { cn } from "cn";
import { useId } from "react";

import { panelClass, panelHeadingClass } from "./classes.ts";

import type { ReactNode, Ref } from "react";

export interface PanelProps {
  /** The panel's heading; it also names the panel. */
  readonly title?: string;
  /** Use 2 for a top-level section immediately below the page title. */
  readonly headingLevel?: 2 | 3;
  /** Makes the heading a programmatic focus target. */
  readonly headingRef?: Ref<HTMLHeadingElement>;
  /** The heading's own ID, to focus it by. It makes the heading a target too. */
  readonly headingId?: string | undefined;
  /** Muted text after the title, such as "2 of 5 done". */
  readonly count?: ReactNode;
  /** A control at the end of the heading's row. */
  readonly action?: ReactNode;
  /** The panel's name when it has no title. */
  readonly label?: string;
  /** Keeps the panel's state while it has nothing to show. */
  readonly hidden?: boolean;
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
  headingLevel = 3,
  headingRef,
  headingId,
  count,
  action,
  label,
  hidden,
  className,
  children,
}: PanelProps) {
  const ownId = useId();
  const id = headingId ?? ownId;
  const Heading = headingLevel === 2 ? "h2" : "h3";

  const heading =
    title === undefined ? null : (
      <Heading
        ref={headingRef}
        id={id}
        tabIndex={
          headingRef === undefined && headingId === undefined ? undefined : -1
        }
        // Not through `cn`, which takes `text-heading` for a colour and drops it.
        className={`${panelHeadingClass} flex items-baseline gap-2 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring`}
      >
        {title}{" "}
        {count === undefined ? null : (
          <span className="text-[13px] font-normal text-muted-foreground">
            {count}
          </span>
        )}
      </Heading>
    );

  return (
    <section
      hidden={hidden}
      aria-label={label}
      aria-labelledby={title === undefined ? undefined : id}
      className={cn(panelClass, "flex min-w-0 flex-col gap-3", className)}
    >
      {action === undefined ? (
        heading
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {heading}
          {action}
        </div>
      )}
      {children}
    </section>
  );
}
