import { useId } from "react";

import type { ReactNode } from "react";

export interface PanelProps {
  readonly title: string;
  /** Muted text after the title, such as "2 of 5 done". */
  readonly count?: string;
  readonly children: ReactNode;
}

/** A bordered section of the issue page, named by its heading. */
export function Panel({ title, count, children }: PanelProps) {
  const id = useId();

  return (
    <section
      aria-labelledby={id}
      className="flex flex-col gap-3 rounded-lg border border-line bg-background p-5 max-[640px]:p-4"
    >
      <h3
        id={id}
        className="flex items-baseline gap-2 text-[15px] font-semibold text-strong"
      >
        {title}
        {count === undefined ? null : (
          <span className="text-[13px] font-normal text-muted-foreground">
            {count}
          </span>
        )}
      </h3>
      {children}
    </section>
  );
}
