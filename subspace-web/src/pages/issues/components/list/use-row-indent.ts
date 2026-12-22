import { useMediaQuery } from "@/lib/hooks/use-media-query.ts";

/** The indent per level, in pixels, on wide and on narrow screens. */
const indent = 30;
const narrowIndent = 22;

/** Width of the icon-xs disclosure button. */
export const trackerDisclosureWidth = 24;
const narrowQuery = "(max-width: 760px)";

/** A row's left padding and its per-level step, narrower on phones. */
export function useRowIndent(depth: number, gutter: number) {
  const narrow = useMediaQuery(narrowQuery);
  const step = narrow ? narrowIndent : indent;
  const start = (narrow ? 12 : 16) + gutter;

  return { step, start, style: { paddingLeft: start + depth * step } };
}
