import { use, useLayoutEffect } from "react";
import { createPortal } from "react-dom";

import { PageChromeContext } from "./page-chrome.ts";

import type { ReactNode } from "react";
import type { PageWidth } from "./page-chrome.ts";

export interface PageHeaderProps {
  /** The page's `h1`, shown in the top bar. */
  readonly title: string;
  /** One line beside the title (hidden on narrow screens). */
  readonly description?: string | undefined;
  /**
   * Buttons at the top right of the page. Pass several in a fragment, not in
   * an element: the top bar counts them to decide where they fit.
   */
  readonly actions?: ReactNode;
  /** Links to the pages beside this one, in a row under the top bar. */
  readonly tabs?: ReactNode;
  /** The main column's width (default "full"). */
  readonly width?: PageWidth;
}

/**
 * Sets the shell's top bar for the current page: title, description,
 * actions, tabs and the main column's width. It renders nothing where it is
 * placed. Every shell page has exactly one.
 *
 * ```tsx
 * <PageHeader title="My issues" description="Issues you are assigned, own or follow."
 *   actions={<Button size="sm">New issue</Button>} />
 * ```
 */
export function PageHeader({
  title,
  description,
  actions,
  tabs,
  width = "full",
}: PageHeaderProps) {
  const chrome = use(PageChromeContext);
  const publish = chrome?.publish;

  useLayoutEffect(() => {
    publish?.({ title, description: description ?? null, width });
  }, [publish, title, description, width]);

  useLayoutEffect(
    () => () => {
      publish?.(null);
    },
    [publish],
  );

  return (
    <>
      {chrome?.actionsSlot ? createPortal(actions, chrome.actionsSlot) : null}
      {chrome?.tabsSlot ? createPortal(tabs, chrome.tabsSlot) : null}
    </>
  );
}
