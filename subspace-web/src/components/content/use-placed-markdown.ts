import { useMemo } from "react";

import { useRefPattern } from "@/integrations/refs/queries.ts";
import { renderPlacedMarkdown } from "@/lib/markdown/render-markdown.ts";

/** Markdown for `PlacedText`, with where its text stands in the source; null for none. */
export function usePlacedMarkdown(source: string | null) {
  const refPattern = useRefPattern();

  return useMemo(
    () =>
      source === null
        ? null
        : renderPlacedMarkdown(source, { refPattern, fileImages: "inline" }),
    [source, refPattern],
  );
}
