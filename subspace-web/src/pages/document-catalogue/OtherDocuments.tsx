import { useId, useState } from "react";

import { panelHeadingClass } from "@/components/patterns/classes.ts";
import { canManageProjectPages } from "@/integrations/documents/access.ts";
import { useProjectDocuments } from "@/integrations/documents/queries.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";

import { DocumentRows } from "./DocumentRows.tsx";
import { UnarchiveMenu } from "./UnarchiveMenu.tsx";

import type { Project } from "@/integrations/projects/types.ts";
import type { DocumentSearch } from "@/lib/document-search.ts";

interface OtherDocumentsProps {
  readonly project: Project;
  readonly search: DocumentSearch;
}

/**
 * The project's documents that its page tree does not hold: archived ones,
 * which go back to the tree with Unarchive, and those that it uses but that
 * belong elsewhere. Without any, or when the list does not load, nothing
 * shows.
 */
export function OtherDocuments({ project, search }: OtherDocumentsProps) {
  const id = useId();
  const linked = useProjectDocuments(project.key);
  const canManage = canManageProjectPages(useIdentity(), project);
  const [section, setSection] = useState<HTMLElement | null>(null);

  const others = (linked.data ?? []).filter(
    ({ archivedAt, home }) => archivedAt !== null || home?.id !== project.id,
  );

  if (others.length === 0) return null;

  return (
    <section
      ref={setSection}
      aria-labelledby={id}
      tabIndex={-1}
      className="flex flex-col gap-2 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
    >
      <h2 id={id} className={panelHeadingClass}>
        Other documents
      </h2>
      <DocumentRows
        label="Other documents"
        project={project}
        documents={others}
        search={search}
      >
        {(document) =>
          // One of the project's own is here because it is archived.
          canManage && document.home?.id === project.id ? (
            <UnarchiveMenu page={document} section={section} />
          ) : null
        }
      </DocumentRows>
    </section>
  );
}
