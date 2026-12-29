import { useId, useState } from "react";

import { Icon } from "./Icon.tsx";

import type { ReactNode } from "react";

interface FoldingGroupProps {
  readonly label: ReactNode;
  /** A sibling control that stays available when the group is closed. */
  readonly action?: ReactNode;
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
  action,
  children,
  initiallyOpen = true,
}: FoldingGroupProps) {
  const panel = useId();
  const [open, setOpen] = useState(initiallyOpen);
  const [defaultOpen, setDefaultOpen] = useState(initiallyOpen);

  if (defaultOpen !== initiallyOpen) {
    setDefaultOpen(initiallyOpen);
    setOpen(initiallyOpen);
  }

  const toggle = () => {
    setOpen((current) => !current);
  };

  const heading = (
    <>
      <Icon
        name="chevronDown"
        size={14}
        className="shrink-0 -rotate-90 text-muted-foreground transition-transform group-open:rotate-0 group-aria-expanded:rotate-0"
      />
      {label}
    </>
  );

  const frame = "overflow-hidden rounded-lg border border-line bg-background";

  const control =
    "flex min-h-9 cursor-pointer items-center gap-2 bg-pane px-4 py-1 text-[13px] font-semibold text-strong select-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring";

  const body = open ? children : null;

  // A summary activates its entire label. Keep a second control outside it.
  if (action !== undefined && action !== null)
    return (
      <div className={frame}>
        <div className="flex flex-wrap items-center bg-pane text-[13px]">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={panel}
            onClick={toggle}
            className={`group min-w-0 flex-auto text-left ${control}`}
          >
            {heading}
          </button>
          {action}
        </div>
        <div id={panel} hidden={!open}>
          {body}
        </div>
      </div>
    );

  return (
    <details
      open={open}
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
      }}
      className={`group ${frame}`}
    >
      <summary
        onClick={(event) => {
          event.preventDefault();
          toggle();
        }}
        className={`list-none [&::-webkit-details-marker]:hidden ${control}`}
      >
        {heading}
      </summary>
      {body}
    </details>
  );
}
