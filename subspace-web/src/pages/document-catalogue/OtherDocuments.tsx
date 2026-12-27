import { useId } from "react";

import { panelHeadingClass } from "@/components/patterns/classes.ts";
import { useProjectDocuments } from "@/integrations/documents/queries.ts";

import { DocumentRows } from "./DocumentRows.tsx";

import type { Project } from "@/integrations/projects/types.ts";
import type { DocumentSearch } from "@/lib/document-search.ts";

interface OtherDocumentsProps {
  readonly project: Project;
  readonly search: DocumentSearch;
}

/**
 * The project's documents that its page tree does not hold: archived ones,
 * and those that it uses but that belong elsewhere. Without any, or when
 * the list does not load, nothing shows.
 */
export function OtherDocuments({ project, search }: OtherDocumentsProps) {
  const id = useId();
  const linked = useProjectDocuments(project.key);

  const others = (linked.data ?? []).filter(
    ({ archivedAt, home }) => archivedAt !== null || home?.id !== project.id,
  );

  if (others.length === 0) return null;

  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h2 id={id} className={panelHeadingClass}>
        Other documents
      </h2>
      <DocumentRows
        label="Other documents"
        project={project}
        documents={others}
        search={search}
      />
    </section>
  );
}
