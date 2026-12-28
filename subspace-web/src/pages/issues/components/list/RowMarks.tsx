import { cn } from "cn";

import type { TreeMark } from "@/pages/issues/tree.ts";

export interface RowMarksProps {
  readonly marks: readonly TreeMark[];
}

/**
 * The connector lines left of a nested row: rails, a tee or an elbow. The row
 * sets where its levels start and how far apart they are.
 */
export function RowMarks({ marks }: RowMarksProps) {
  return marks.map((mark) => (
    <span
      key={`${mark.kind}-${String(mark.level)}`}
      aria-hidden="true"
      style={{ "--mark-level": mark.level }}
      className={cn(
        "pointer-events-none absolute left-[calc(var(--row-start)+8px+(var(--mark-level)-1)*var(--row-step))] w-[calc(var(--row-step)-10px)] border-muted-foreground/45",
        mark.kind === "rail" && "inset-y-0 border-l",
        mark.kind === "tee" && "top-1/2 border-t",
        mark.kind === "elbow" && "top-0 h-1/2 rounded-bl-md border-b border-l",
      )}
    />
  ));
}
