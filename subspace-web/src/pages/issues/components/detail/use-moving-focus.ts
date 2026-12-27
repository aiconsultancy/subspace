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
 * one that now has its ID takes it. The handlers go around both places.
 */
export function useMovingFocus() {
  const focused = useRef<{ button: HTMLElement; id: string }>(null);

  useLayoutEffect(() => {
    if (focused.current === null) return;
    const { button, id } = focused.current;
    const moved = document.querySelector<HTMLElement>(`[id="${id}"]`);
    const active = document.activeElement;

    if (moved !== button && (active === button || active === document.body))
      moved?.focus({ preventScroll: true });
  });

  return {
    handleFocus: ({ target }: FocusEvent<HTMLElement>) => {
      focused.current = { button: target, id: target.id };
    },
    handleBlur: () => {
      focused.current = null;
    },
  };
}
