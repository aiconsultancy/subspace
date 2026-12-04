import { cn } from "cn";

import type { CSSProperties } from "react";
import type { TreeMark } from "@/integrations/issues/tree.ts";

export interface RowMarksProps {
  readonly marks: readonly TreeMark[];
  /** The indent per level, in pixels. */
  readonly step: number;
  /** The row's own left padding at depth 0, in pixels. */
  readonly start: number;
}

/** The connector lines left of a nested row: rails, a tee or an elbow. */
export function RowMarks({ marks, step, start }: RowMarksProps) {
  return marks.map((mark) => {
    const style: CSSProperties = {
      left: start + 8 + (mark.level - 1) * step,
      width: step - 10,
    };

    return (
      <span
        key={`${mark.kind}-${String(mark.level)}`}
        aria-hidden="true"
        style={style}
        className={cn(
          "pointer-events-none absolute border-muted-foreground/45",
          mark.kind === "rail" && "inset-y-0 border-l",
          mark.kind === "tee" && "top-1/2 border-t",
          mark.kind === "elbow" &&
            "top-0 h-1/2 rounded-bl-md border-b border-l",
        )}
      />
    );
  });
}
