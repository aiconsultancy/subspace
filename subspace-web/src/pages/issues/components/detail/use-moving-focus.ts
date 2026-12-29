import { useLayoutEffect, useRef } from "react";

import type { FocusEvent } from "react";

/** Each ID is on a button in the Add row or on what takes its place, never both. */
export const addIds = {
  description: "issue-description",
  evidence: "issue-add-evidence",
  files: "issue-add-files",
  removedFiles: "issue-removed-files",
} as const;

/** Retry on the files, and headings that can take its focus once it has gone. */
export const retryIds = {
  button: "issue-retry-files",
  files: "issue-attachments",
  activity: "issue-activity",
} as const;

/** Only the first of these on the page is meant, in the page's own order. */
const afterRetry = `#${addIds.files}, #${retryIds.files}, #${retryIds.activity}`;

/** What has the button's ID now, or for Retry, which goes for good, what comes next. */
function successor(id: string) {
  return (
    document.querySelector<HTMLElement>(`[id="${id}"]`) ??
    (id === retryIds.button
      ? document.querySelector<HTMLElement>(afterRetry)
      : null)
  );
}

/**
 * Keeps focus on a button that moves between the Add row and its panel.
 * Removing or hiding a focused button drops focus without a blur, so the
 * one that now has its ID takes it, or what follows Retry. The page scrolls
 * there only when the person moved it: a change by someone else, or the
 * answer to a Retry, does not pull the page.
 */
export function useMovingFocus() {
  const focused = useRef<{ button: HTMLElement; id: string }>(null);
  const pressed = useRef(false);

  useLayoutEffect(() => {
    const preventScroll = !pressed.current;

    pressed.current = false;

    if (focused.current === null) return;
    const { button, id } = focused.current;
    const moved = successor(id);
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
