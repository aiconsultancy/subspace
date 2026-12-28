import { Markdown } from "@/components/content/index.ts";
import { panelClass } from "@/components/patterns/classes.ts";

import type { ReactNode } from "react";

interface ProjectDocumentTextProps {
  readonly title: string;
  readonly content: string;
  /** The text as the page draws it, when not as plain Markdown. */
  readonly children?: ReactNode;
}

/** The text of a project's or an initiative's document, or that it has none. */
export function ProjectDocumentText({
  title,
  content,
  children,
}: ProjectDocumentTextProps) {
  return (
    <article aria-label={title} className={panelClass}>
      <h2 className="sr-only">{title}</h2>
      {content.trim() === "" ? (
        <p className="text-muted-foreground">This document is empty.</p>
      ) : (
        (children ?? <Markdown source={content} />)
      )}
    </article>
  );
}
