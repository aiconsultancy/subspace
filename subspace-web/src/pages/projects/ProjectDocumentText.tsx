import { Markdown } from "@/components/content/index.ts";
import { panelClass } from "@/components/patterns/classes.ts";

interface ProjectDocumentTextProps {
  readonly title: string;
  readonly content: string;
}

/** The text of a project's or an initiative's document, or that it has none. */
export function ProjectDocumentText({
  title,
  content,
}: ProjectDocumentTextProps) {
  return (
    <article aria-label={title} className={panelClass}>
      <h2 className="sr-only">{title}</h2>
      {content.trim() === "" ? (
        <p className="text-muted-foreground">This document is empty.</p>
      ) : (
        <Markdown source={content} />
      )}
    </article>
  );
}
