import { cn } from "cn";

import type { ReactNode } from "react";

export interface RowDividerProps {
  /** `primary` for what the reader should not miss. */
  readonly tone?: "muted" | "primary";
  readonly children: ReactNode;
}

const tones = {
  muted: "text-muted-foreground before:bg-line after:bg-line",
  primary: "font-medium text-primary before:bg-primary/50 after:bg-primary/50",
};

/** Words in the middle of a line across the messages. */
export function RowDivider({ tone = "muted", children }: RowDividerProps) {
  return (
    <p
      className={cn(
        "flex h-8 items-center gap-3 px-2 pb-1 text-xs before:h-px before:flex-1 after:h-px after:flex-1",
        tones[tone],
      )}
    >
      {children}
    </p>
  );
}
