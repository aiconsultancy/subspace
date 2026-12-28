import type { ReactNode } from "react";

export interface PanelSectionProps {
  readonly heading: string;
  readonly children: ReactNode;
}

/** One part of the panel beside a channel, under its heading. */
export function PanelSection({ heading, children }: PanelSectionProps) {
  return (
    <section>
      <h3 className="mb-1.5 text-xs font-semibold text-muted-foreground">
        {heading}
      </h3>
      {children}
    </section>
  );
}
