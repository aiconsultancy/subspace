import { cn } from "cn";

import type { ReactNode, Ref } from "react";

export interface ScrollRegionProps {
  /** The region's accessible name, such as "Projects". */
  readonly label: string;
  /** Overflow, size and frame; the focus ring is built in. */
  readonly className?: string;
  readonly ref?: Ref<HTMLElement>;
  readonly children: ReactNode;
}

/**
 * A named region whose content scrolls, such as a wide table or a sheet's
 * cells. It takes focus from Tab so the arrow keys can scroll it (WCAG
 * 2.1.1), and shows the focus ring inside its edge.
 */
export function ScrollRegion({
  label,
  className,
  ref,
  children,
}: ScrollRegionProps) {
  return (
    <section
      ref={ref}
      aria-label={label}
      // A scrolling region the keyboard must reach; jsx-a11y does not know them.
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      className={cn(
        "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring",
        className,
      )}
    >
      {children}
    </section>
  );
}
