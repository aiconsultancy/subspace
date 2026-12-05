import { useId } from "react";

import { FileViewerHost } from "./FileViewerHost.tsx";
import { MarkdownBody } from "./MarkdownBody.tsx";

export interface MarkdownProps {
  /** Markdown as the API stores it. */
  readonly source: string;
  readonly className?: string;
  /** Issue-file images inline (the default) or as links that open the viewer. */
  readonly fileImages?: "inline" | "link";
}

/**
 * Renders the API's Markdown safely: headings start at `h3`, raw HTML
 * shows as text, links are limited to safe targets, keys become reference
 * tiles, mentions are marked, issue-file links open the viewer and
 * issue-file images load with the sign-in token.
 */
export function Markdown({ source, className, fileImages }: MarkdownProps) {
  const owner = useId();

  return (
    <MarkdownBody
      source={source}
      className={className}
      fileImages={fileImages}
      owner={owner}
    >
      <FileViewerHost owner={owner} />
    </MarkdownBody>
  );
}
