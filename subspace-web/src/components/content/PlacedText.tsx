import { useId } from "react";

import { FileViewerHost } from "./FileViewerHost.tsx";
import { RenderedText } from "./RenderedText.tsx";

import type { PlacedMarkdown } from "@/lib/markdown/render-markdown.ts";
import type { TextRuns } from "./markdown-tree.tsx";

interface PlacedTextProps {
  readonly rendered: PlacedMarkdown;
  readonly runs: TextRuns;
}

/** What `usePlacedMarkdown` gives, as `Markdown` shows it, with its text drawn by `runs`. */
export function PlacedText({ rendered, runs }: PlacedTextProps) {
  const owner = useId();

  return (
    <RenderedText rendered={rendered} owner={owner} runs={runs}>
      <FileViewerHost owner={owner} />
    </RenderedText>
  );
}
