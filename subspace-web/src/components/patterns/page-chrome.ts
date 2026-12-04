import { createContext } from "react";

/** How wide a page's main column is: lists 1180px, detail and forms 960px, or the full width. */
export type PageWidth = "wide" | "narrow" | "full";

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
}

export const PageChromeContext = createContext<PageChromeContextValue | null>(
  null,
);
