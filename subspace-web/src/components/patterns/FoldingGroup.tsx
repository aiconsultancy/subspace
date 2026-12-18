import { useId, useState } from "react";

import { Icon } from "./Icon.tsx";

import type { ReactNode } from "react";

interface FoldingGroupProps {
  readonly label: ReactNode;
  readonly children: ReactNode;
  readonly initiallyOpen?: boolean;
}

/**
 * A bordered list group with a keyboard-accessible disclosure button.
 * Closed groups do not mount their body children into the DOM.
 */
export function FoldingGroup({
  label,
  children,
  initiallyOpen = true,
}: FoldingGroupProps) {
  const [open, setOpen] = useState(initiallyOpen);
  const bodyId = useId();

  return (
    <div
      data-folding-group=""
      className="overflow-hidden rounded-lg border border-line bg-background"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => {
          setOpen((current) => !current);
        }}
        className="flex min-h-9 w-full cursor-pointer items-center gap-2 bg-pane px-4 py-1 text-left text-[13px] font-semibold text-strong select-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
      >
        <Icon
          name="chevronDown"
          size={14}
          className={
            open
              ? "shrink-0 rotate-0 text-muted-foreground transition-transform"
              : "shrink-0 -rotate-90 text-muted-foreground transition-transform"
          }
        />
        {label}
      </button>
      <div id={bodyId} hidden={!open}>
        {open ? children : null}
      </div>
    </div>
  );
}
