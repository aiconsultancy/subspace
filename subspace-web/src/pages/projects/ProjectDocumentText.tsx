import { panelClass } from "@/components/patterns/classes.ts";

import type { ReactNode } from "react";

interface ProjectDocumentTextProps {
  readonly title: string;
  readonly empty: boolean;
  /** The text as the page draws it. */
  readonly children: ReactNode;
}

/** The text of a project's or an initiative's document, or that it has none. */
export function ProjectDocumentText({
  title,
  empty,
  children,
}: ProjectDocumentTextProps) {
  return (
    <article aria-label={title} className={`document-prose ${panelClass}`}>
      <h2 className="sr-only">{title}</h2>
      {empty ? (
        <p className="text-muted-foreground">This document is empty.</p>
      ) : (
        children
      )}
    </article>
  );
}
