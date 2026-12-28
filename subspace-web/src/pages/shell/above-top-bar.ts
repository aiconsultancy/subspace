import type { CSSProperties } from "react";

/**
 * For a strip above the top bar, on a phone that keeps the top edge for
 * itself: the strip has that room, and covers the same room in the top bar,
 * which needs it once the page has scrolled. A style, not classes, so that
 * only the mock builds hold it.
 */
export function aboveTopBar(padding: string): CSSProperties {
  return {
    position: "relative",
    zIndex: 21,
    paddingTop: `max(${padding}, env(safe-area-inset-top))`,
    marginBottom: "min(0px, 0.5rem - env(safe-area-inset-top))",
  };
}
