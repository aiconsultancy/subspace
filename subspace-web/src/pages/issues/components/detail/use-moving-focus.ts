import { useLayoutEffect, useRef } from "react";

import type { FocusEvent } from "react";

/** Each ID is on a button in the Add row or on what takes its place, never both. */
export const addIds = {
  description: "issue-description",
  evidence: "issue-add-evidence",
  files: "issue-add-files",
  removedFiles: "issue-removed-files",
} as const;

/**
 * Keeps focus on a button that moves between the Add row and its panel.
 * Removing or hiding a focused button drops focus without a blur, so the
 * one that now has its ID takes it. The page scrolls there only when the
 * person moved it: a change by someone else does not pull the page.
 */
export function useMovingFocus() {
  const focused = useRef<{ button: HTMLElement; id: string }>(null);
  const pressed = useRef(false);

  useLayoutEffect(() => {
    const preventScroll = !pressed.current;

    pressed.current = false;

    if (focused.current === null) return;
    const { button, id } = focused.current;
    const moved = document.querySelector<HTMLElement>(`[id="${id}"]`);
    const active = document.activeElement;

    if (moved !== button && (active === button || active === document.body))
      moved?.focus({ preventScroll });
  });

  return {
    /** Call it with the person's own change that can move the button. */
    handlePress: () => {
      pressed.current = true;
    },
    handleFocus: ({ target }: FocusEvent<HTMLElement>) => {
      focused.current = { button: target, id: target.id };
    },
    handleBlur: ({ target }: FocusEvent<HTMLElement>) => {
      // The window losing focus, to a file picker say, leaves the button active.
      if (document.activeElement !== target) focused.current = null;
    },
  };
}
