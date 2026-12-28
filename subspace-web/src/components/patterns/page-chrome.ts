import { createContext } from "react";

/**
 * How wide a page's main column is: lists 1180px, detail and forms 960px, or
 * the full width. `fill` also takes the window's height, for a page whose
 * columns scroll on their own.
 */
export type PageWidth = "wide" | "narrow" | "full" | "fill";

export interface PageChrome {
  readonly title: string;
  readonly description: string | null;
  readonly width: PageWidth;
}

export interface PageChromeContextValue {
  /** Sets the top bar's title, description and the main width; null clears them. */
  readonly publish: (chrome: PageChrome | null) => void;
  /** Where page actions render, in the top bar. */
  readonly actionsSlot: HTMLElement | null;
  /** Where links to a page's sibling pages render, under the top bar. */
  readonly tabsSlot: HTMLElement | null;
}

export const PageChromeContext = createContext<PageChromeContextValue | null>(
  null,
);
