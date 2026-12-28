import { cn } from "cn";
import { useLayoutEffect, useRef } from "react";

import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";

import type { InboxGroup } from "./groups.ts";

export interface InboxGroupControlsProps {
  readonly group: InboxGroup;
  readonly open: boolean;
  readonly busy: boolean;
  readonly onToggle: () => void;
  readonly onRead: (ids: ReadonlySet<string>) => void;
}

/** Under a group's newest row: shows the earlier ones, and marks them all read. */
export function InboxGroupControls({
  group: { newest, earlier },
  open,
  busy,
  onToggle,
  onRead,
}: InboxGroupControlsProps) {
  const unread = [newest, ...earlier].filter((item) => !item.isRead);
  const markable = unread.length > 1;
  const toggle = useRef<HTMLButtonElement>(null);
  const pressed = useRef(false);

  // The button goes once they are read, and would take the focus with it.
  useLayoutEffect(() => {
    if (markable || !pressed.current) return;

    pressed.current = false;

    if (document.activeElement === document.body) toggle.current?.focus();
  }, [markable]);

  return (
    <div className="flex flex-wrap gap-2 pt-1">
      <Button
        ref={toggle}
        type="button"
        variant="ghost"
        size="sm"
        className="-ml-2.5"
        aria-expanded={open}
        aria-label={`${earlier.length} earlier: ${newest.title}`}
        onClick={onToggle}
      >
        <Icon
          name="chevronDown"
          size={14}
          className={cn(!open && "-rotate-90")}
        />
        {earlier.length} earlier
      </Button>
      {markable ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy}
          aria-label={`Mark ${unread.length} read: ${newest.title}`}
          onClick={() => {
            pressed.current = true;
            onRead(new Set(unread.map((item) => item.id)));
          }}
        >
          Mark {unread.length} read
        </Button>
      ) : null}
    </div>
  );
}
