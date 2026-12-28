import { useMemo } from "react";

import { useRefPattern } from "@/integrations/refs/queries.ts";
import { renderMarkdown } from "@/lib/markdown/render-markdown.ts";

import { RenderedText } from "./RenderedText.tsx";

import type { ReactNode } from "react";

export interface MarkdownBodyProps {
  /** Markdown as the API stores it. */
  readonly source: string;
  readonly className?: string | undefined;
  /** Issue-file images inline (the default) or as links that open the viewer. */
  readonly fileImages?: "inline" | "link" | undefined;
  /** The viewer owner that issue-file links open the viewer as. */
  readonly owner: string;
  readonly children?: ReactNode;
}

/**
 * The rendered Markdown without a viewer of its own: issue-file links open
 * the viewer as `owner`. `Markdown` pairs it with a viewer host; the viewer
 * uses it directly, so a file link in a previewed file opens in place.
 */
export function MarkdownBody({
  source,
  className,
  fileImages = "inline",
  owner,
  children,
}: MarkdownBodyProps) {
  const pattern = useRefPattern();

  const rendered = useMemo(
    () => renderMarkdown(source, { refPattern: pattern, fileImages }),
    [source, pattern, fileImages],
  );

  return (
    <RenderedText rendered={rendered} className={className} owner={owner}>
      {children}
    </RenderedText>
  );
}
