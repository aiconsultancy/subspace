import { useLayoutEffect, useRef } from "react";

import type { FocusEvent, RefObject } from "react";

interface RowFocusOptions {
  /** Another scope is another list, so there is no place to keep. */
  readonly scope?: string;
  /** The button that loads more, and the index of the first row it loaded last. */
  readonly more?: {
    readonly button: RefObject<HTMLElement | null>;
    readonly first: number;
  };
  /** Takes focus when no row is left. Without it, the page does. */
  readonly empty?: RefObject<HTMLElement | null>;
}

/** Follow a removed row or paging button only if focus has not moved to another control. */
export function useRowFocus<List extends HTMLElement>({
  scope = "",
  more,
  empty,
}: RowFocusOptions = {}) {
  const list = useRef<List>(null);

  const last = useRef<{
    scope: string;
    target: Element;
    index: number | "more";
    page: HTMLElement | null;
  } | null>(null);

  function handleFocus({ currentTarget, target }: FocusEvent<HTMLElement>) {
    const page = currentTarget.closest("main");

    if (target === more?.button.current) {
      last.current = { scope, target, index: "more", page };

      return;
    }

    const row = target.closest("li");
    last.current = row
      ? {
          scope,
          target: row,
          index: Array.from(currentTarget.querySelectorAll("li")).indexOf(row),
          page,
        }
      : null;
  }

  useLayoutEffect(() => {
    const prior = last.current;

    if (!prior || prior.target.isConnected) return;

    last.current = null;

    if (scope !== prior.scope || document.activeElement !== document.body)
      return;

    const index = prior.index === "more" ? (more?.first ?? 0) : prior.index;
    const rows = list.current?.querySelectorAll("li") ?? [];
    const next = rows[Math.min(index, rows.length - 1)];

    const destination =
      next?.querySelector<HTMLElement>("a,span[tabindex='-1']") ??
      empty?.current ??
      prior.page;

    destination?.focus();
  });

  return { list, handleFocus };
}
