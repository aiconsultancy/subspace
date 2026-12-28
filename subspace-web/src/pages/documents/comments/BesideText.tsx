import type { ReactNode } from "react";

interface BesideTextProps {
  /** The text, to read or to edit, and what stands above and below it. */
  readonly children: ReactNode;
  readonly side: ReactNode;
}

/** A document's text with a column beside it, or under it on a phone. */
export function BesideText({ children, side }: BesideTextProps) {
  return (
    <div className="grid items-start gap-6 min-[981px]:grid-cols-[minmax(0,1fr)_300px]">
      <div className="flex min-w-0 flex-col gap-4">{children}</div>
      <div className="flex min-w-0 flex-col gap-4 self-stretch">{side}</div>
    </div>
  );
}
