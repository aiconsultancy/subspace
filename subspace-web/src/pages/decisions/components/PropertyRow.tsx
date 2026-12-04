import type { ReactNode } from "react";

export interface PropertyRowProps {
  readonly term: string;
  readonly children: ReactNode;
}

/** One term and its value in the decision's properties. */
export function PropertyRow({ term, children }: PropertyRowProps) {
  return (
    <>
      <dt className="text-muted-foreground">{term}</dt>
      <dd className="min-w-0 [&_.truncate]:whitespace-normal">{children}</dd>
    </>
  );
}
