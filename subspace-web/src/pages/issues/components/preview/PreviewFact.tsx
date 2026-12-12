import type { ReactNode } from "react";

export interface FactProps {
  readonly term: string;
  readonly children: ReactNode;
}

/** One term and its value in the preview's facts. */
export function Fact({ term, children }: FactProps) {
  return (
    <>
      <dt className="text-muted-foreground">{term}</dt>
      <dd className="m-0 min-w-0 wrap-anywhere">{children}</dd>
    </>
  );
}
