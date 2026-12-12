import { ScrollRegion } from "@/components/patterns/ScrollRegion.tsx";

import { MarkdownBody } from "./MarkdownBody.tsx";
import { useViewerOwner } from "./viewer-markdown.ts";
import { viewerSheetClass } from "./viewer-sheet.ts";

export interface TextViewProps {
  readonly title: string;
  readonly text: string;
  /** Show as formatted Markdown rather than as text. */
  readonly markdown: boolean;
  /** Only the first 512 KB is shown. */
  readonly truncated: boolean;
}

/**
 * Text, code and Markdown on a sheet that fills a focusable scroll region.
 * Text is a `pre`; Markdown is an article with the app's safe rendering
 * and tiles.
 */
export function TextView({ title, text, markdown, truncated }: TextViewProps) {
  const owner = useViewerOwner();

  return (
    <ScrollRegion label={title} className="size-full overflow-auto p-3 sm:p-6">
      <div className={viewerSheetClass}>
        {markdown ? (
          <article aria-label={title}>
            <MarkdownBody source={text} owner={owner} />
          </article>
        ) : (
          <pre className="font-mono text-mono leading-relaxed break-words whitespace-pre-wrap text-foreground">
            {text}
          </pre>
        )}
        {truncated ? (
          <p className="mt-4 border-t border-line pt-3 text-xs text-muted-foreground">
            This shows the first 512 KB. Download the file to read all of it.
          </p>
        ) : null}
      </div>
    </ScrollRegion>
  );
}
