import { ScrollRegion } from "@/components/patterns/ScrollRegion.tsx";

import { isBareMermaid } from "@/lib/markdown/mermaid-source.ts";

import { MermaidDiagram } from "./MermaidDiagram.tsx";
import { MarkdownBody } from "./MarkdownBody.tsx";
import { useViewerOwner } from "./viewer-markdown.ts";
import { viewerSheetClass } from "./viewer-sheet.ts";

import type { ReactNode } from "react";

export interface TextViewProps {
  readonly title: string;
  readonly text: string;
  readonly format: "text" | "markdown" | "mermaid";
  /** Only the first 512 KB is shown. */
  readonly truncated: boolean;
}

/**
 * Text, code and Markdown on a sheet that fills a focusable scroll region.
 * Text is a `pre`; Markdown is an article with the app's safe rendering
 * and tiles.
 */
export function TextView({ title, text, format, truncated }: TextViewProps) {
  const owner = useViewerOwner();

  const markdown = (
    <article aria-label={title}>
      <MarkdownBody source={text} owner={owner} />
    </article>
  );

  const bareDiagram =
    format === "markdown" && !truncated && isBareMermaid(text);

  let body: ReactNode;

  if (format === "mermaid" || bareDiagram) {
    body = (
      <MermaidDiagram
        source={text}
        fallback={bareDiagram ? markdown : undefined}
        showDisclosure={false}
      />
    );
  } else if (format === "markdown") {
    body = markdown;
  } else {
    body = (
      <pre className="font-mono text-mono leading-relaxed break-words whitespace-pre-wrap text-foreground">
        {text}
      </pre>
    );
  }

  return (
    <ScrollRegion label={title} className="size-full overflow-auto p-3 sm:p-6">
      <div className={viewerSheetClass}>
        {body}
        {truncated ? (
          <p className="mt-4 border-t border-line pt-3 text-xs text-muted-foreground">
            This shows the first 512 KB. Download the file to read all of it.
          </p>
        ) : null}
      </div>
    </ScrollRegion>
  );
}
