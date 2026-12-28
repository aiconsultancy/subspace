import { useId } from "react";

import { ListStatus } from "@/components/patterns/ListStatus.tsx";
import { panelHeadingClass } from "@/components/patterns/classes.ts";
import { useProjectDocuments } from "@/integrations/documents/queries.ts";
import { compareNames } from "@/integrations/identity/identity.ts";

import { DocumentRows } from "./DocumentRows.tsx";

import type { ProjectDocumentSummary } from "@/integrations/documents/types.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type { DocumentSearch } from "@/lib/document-search.ts";

interface OtherDocumentsProps {
  readonly project: Project;
  /** Every page of the project, archived ones included. */
  readonly pages: readonly ProjectDocumentSummary[];
  readonly search: DocumentSearch;
}

/**
 * The project's documents that its page tree does not show: archived ones,
 * and those that it uses but that belong elsewhere. Without any, nothing
 * shows, unless the ones from elsewhere did not load.
 */
export function OtherDocuments({
  project,
  pages,
  search,
}: OtherDocumentsProps) {
  const id = useId();
  const linked = useProjectDocuments(project.key);

  const others = [
    ...pages.filter(({ archivedAt }) => archivedAt !== null),
    ...(linked.data ?? []).filter(({ home }) => home?.id !== project.id),
  ].toSorted((a, b) => compareNames(a.title, b.title));

  const missing = linked.isFetched && linked.data === undefined;

  if (others.length === 0 && !missing) return null;

  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h2 id={id} className={panelHeadingClass}>
        Other documents
      </h2>
      <ListStatus
        query={linked}
        loaded={linked.data !== undefined}
        loading="Loading the documents from elsewhere"
        failed="The documents from elsewhere did not load."
      />
      {others.length === 0 ? null : (
        <DocumentRows
          label="Other documents"
          project={project}
          documents={others}
          search={search}
        />
      )}
    </section>
  );
}
