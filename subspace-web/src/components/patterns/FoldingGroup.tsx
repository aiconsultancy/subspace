import { Icon } from "./Icon.tsx";

import type { ReactNode } from "react";

interface FoldingGroupProps {
  readonly label: ReactNode;
  readonly children: ReactNode;
  readonly initiallyOpen?: boolean;
}

/** A bordered list group, using the browser's keyboard-accessible disclosure. */
export function FoldingGroup({
  label,
  children,
  initiallyOpen = true,
}: FoldingGroupProps) {
  return (
    <details
      open={initiallyOpen}
      className="group overflow-hidden rounded-lg border border-line bg-background"
    >
      <summary className="flex min-h-9 cursor-pointer list-none items-center gap-2 bg-pane px-4 py-1 text-[13px] font-semibold text-strong select-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
        <Icon
          name="chevronDown"
          size={14}
          className="shrink-0 -rotate-90 text-muted-foreground transition-transform group-open:rotate-0"
        />
        {label}
      </summary>
      {children}
    </details>
  );
}
