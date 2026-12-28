import { oncePer } from "@/lib/once-per.ts";

import { renderedRange } from "./passages.ts";
import { renderPlacedMarkdown } from "./render-markdown.ts";

import type { Passage } from "./passages.ts";

/**
 * The words of a passage, on one line and without its markup. A quote can
 * begin or end inside bold text, so it is read with the rest of its
 * paragraph, as far as the passage holds that. A page asks for the same words
 * on each key that is pressed in it.
 */
export const quoteText = oncePer(({ quote, before, after }: Passage) => {
  const above = before.split("\n\n").at(-1) ?? "";
  const below = after.split("\n\n", 1).join("");
  const { positions } = renderPlacedMarkdown(above + quote + below);

  const shown = renderedRange(positions, {
    start: above.length,
    end: above.length + quote.length,
  });

  return (shown ? positions.text.slice(shown.start, shown.end) : quote)
    .replaceAll(/\s+/gu, " ")
    .trim();
});
