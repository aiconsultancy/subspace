import { cn } from "cn";

export interface MarkdownProps {
  /** Markdown as the API stores it. */
  readonly source: string;
  readonly className?: string;
}

/**
 * Renders Markdown with reference tiles, mentions and file links.
 *
 * Placeholder: shows the source as plain text until the content work lands. Pages may rely on
 * the props, not on the output.
 */
export function Markdown({ source, className }: MarkdownProps) {
  return (
    <div className={cn("whitespace-pre-wrap break-words", className)}>
      {source}
    </div>
  );
}
