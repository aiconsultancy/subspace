import { cn } from "cn";
import { useEffect, useRef } from "react";

import { PencilGlyph } from "@/pages/issues/components/PencilGlyph.tsx";

export interface PencilButtonProps {
  /** The property's label, such as "Due date". */
  readonly label: string;
  /** Another property is being edited. */
  readonly hidden: boolean;
  /** Take focus (an edit of this row just ended). */
  readonly focus: boolean;
  readonly onFocused: () => void;
  readonly onClick: () => void;
}

/** "Edit <property>": shown on hover or focus within the row, always on touch. */
export function PencilButton({
  label,
  hidden,
  focus,
  onFocused,
  onClick,
}: PencilButtonProps) {
  const button = useRef<HTMLButtonElement>(null);
  const name = `Edit ${label.toLocaleLowerCase("en-GB")}`;

  useEffect(() => {
    if (!focus) return;

    button.current?.focus();
    onFocused();
  }, [focus, onFocused]);

  return (
    <button
      ref={button}
      type="button"
      aria-label={name}
      title={name}
      aria-keyshortcuts="F2"
      disabled={hidden}
      onClick={onClick}
      className={cn(
        "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 hover:bg-hair hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring pointer-coarse:opacity-100",
        hidden && "invisible",
      )}
    >
      <PencilGlyph />
    </button>
  );
}
