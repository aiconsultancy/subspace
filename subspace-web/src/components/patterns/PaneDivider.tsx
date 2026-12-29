import { cn } from "cn";
import { useCallback, useRef } from "react";

import type { usePaneWidth } from "@/lib/hooks/use-pane-width.ts";
import type { KeyboardEvent, PointerEvent, Ref } from "react";

export interface PaneDividerProps {
  readonly label: string;
  readonly controls?: string;
  readonly divider: ReturnType<typeof usePaneWidth>["divider"];
  readonly className?: string;
  readonly ref?: Ref<HTMLDivElement>;
}

const step = 16;

/**
 * A divider between two panes. Drag from the visible edge or move it with
 * the arrow keys. Double-click or press Enter to restore the default.
 */
export function PaneDivider({
  label,
  controls,
  divider: { paneKey, side, min, max, width, resize, setPreview },
  className,
  ref,
}: PaneDividerProps) {
  const drag = useRef<{ id: number; x: number; size: number } | null>(null);
  const direction = side === "left" ? 1 : -1;

  // Removing a captured handle (e.g. at the narrow breakpoint) can leave
  // no target for pointercancel. Discard its preview on removal as well.
  const attach = useCallback(
    (handle: HTMLDivElement | null) => {
      if (handle === null) return;

      return () => {
        drag.current = null;
        setPreview(null);
      };
    },
    [setPreview],
  );

  const reset = () => {
    resize(null);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const sizes = new Map([
      ["ArrowLeft", width - direction * step],
      ["ArrowRight", width + direction * step],
      ["Home", min],
      ["End", max],
      ["Enter", null],
    ]);

    const next = sizes.get(event.key);

    if (next === undefined || event.altKey || event.metaKey || event.ctrlKey)
      return;
    event.preventDefault();
    resize(next);
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, x: event.clientX, size: width };
  };

  const move = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;

    if (start?.id !== event.pointerId) return;

    const size = start.size + direction * (event.clientX - start.x);

    if (event.type === "pointermove") setPreview(size);
    else {
      drag.current = null;
      resize(size);
    }
  };

  const cancel = () => {
    drag.current = null;
    setPreview(null);
  };

  if (max <= min) return null;

  return (
    <div
      ref={ref}
      className={cn("relative z-10 w-0 shrink-0 self-stretch", className)}
    >
      <div
        key={paneKey}
        ref={attach}
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- An adjustable window splitter, not a thematic break.
        role="separator"
        aria-orientation="vertical"
        aria-label={label}
        aria-controls={controls}
        title={`${label} · Drag or use arrow keys. Double-click or press Enter to reset.`}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={width}
        aria-valuetext={`${width} pixels`}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onDoubleClick={reset}
        onPointerDown={onPointerDown}
        onPointerMove={move}
        onPointerUp={move}
        onPointerCancel={cancel}
        onLostPointerCapture={cancel}
        className="group absolute inset-y-0 -left-[5px] flex w-[10px] cursor-col-resize touch-none items-center justify-center select-none before:absolute before:inset-y-0 before:w-0.5 hover:before:bg-primary focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring active:before:bg-primary pointer-coarse:-left-2 pointer-coarse:w-4"
      >
        <span className="relative h-9 w-1 rounded-full bg-muted-foreground/50 group-hover:bg-primary group-focus-visible:bg-primary group-active:bg-primary" />
      </div>
    </div>
  );
}
