import { useState } from "react";

import { Icon } from "./Icon.tsx";

import type { ReactNode } from "react";

interface FoldingGroupProps {
  readonly label: ReactNode;
  readonly children: ReactNode;
  readonly initiallyOpen?: boolean;
}

/**
 * A bordered list group using the browser's keyboard-accessible disclosure.
 * Closed groups do not mount their body children into the DOM, and changes to
 * `initiallyOpen` (such as switching from All to Done) reset the fold state.
 */
export function FoldingGroup({
  label,
  children,
  initiallyOpen = true,
}: FoldingGroupProps) {
  const [open, setOpen] = useState(initiallyOpen);
  const [defaultOpen, setDefaultOpen] = useState(initiallyOpen);

  if (defaultOpen !== initiallyOpen) {
    setDefaultOpen(initiallyOpen);
    setOpen(initiallyOpen);
  }

  return (
    <details
      open={open}
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
      }}
      className="group overflow-hidden rounded-lg border border-line bg-background"
    >
      <summary
        onClick={(event) => {
          event.preventDefault();
          setOpen((current) => !current);
        }}
        className="flex min-h-9 cursor-pointer list-none items-center gap-2 bg-pane px-4 py-1 text-[13px] font-semibold text-strong select-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring [&::-webkit-details-marker]:hidden"
      >
        <Icon
          name="chevronDown"
          size={14}
          className="shrink-0 -rotate-90 text-muted-foreground transition-transform group-open:rotate-0"
        />
        {label}
      </summary>
      {open ? children : null}
    </details>
  );
}
