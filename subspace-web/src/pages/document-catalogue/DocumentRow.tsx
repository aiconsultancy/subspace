import { Link } from "@tanstack/react-router";

import { FavouriteButton } from "@/pages/documents/FavouriteButton.tsx";
import { UnarchiveButton } from "@/pages/documents/UnarchiveButton.tsx";
import { useDocumentHome } from "@/pages/documents/use-document-home.ts";
import { projectDocumentCaption } from "@/pages/projects/project-documents.ts";

import { CatalogueRowContents } from "./CatalogueRowContents.tsx";
import { catalogueRowClass } from "./catalogue-classes.ts";

import type { ProjectDocumentSummary } from "@/integrations/documents/types.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type { DocumentSearch } from "@/lib/document-search.ts";

interface DocumentRowProps {
  readonly project: Project;
  readonly document: ProjectDocumentSummary;
  readonly search: DocumentSearch;
}

/**
 * A document that opens in the project; one with another home names it. An
 * archived one can be brought back here.
 */
export function DocumentRow({ project, document, search }: DocumentRowProps) {
  const { id, title, home, revisionNumber } = document;
  const { label } = useDocumentHome(home);
  const elsewhere = home !== null && home.id !== project.id;
  const caption = projectDocumentCaption(document);

  return (
    <li className="flex items-center pr-1.5 hover:bg-pane">
      <Link
        to="/projects/$projectKey/documents/$documentId"
        params={{ projectKey: project.key, documentId: id }}
        search={{ ...search, revision: revisionNumber }}
        className={`${catalogueRowClass} min-w-0 flex-1`}
      >
        <CatalogueRowContents
          title={title}
          details={elsewhere ? `${caption} · ${label}` : caption}
          archived={document.archivedAt !== null}
        />
      </Link>
      <FavouriteButton document={document} />
      <UnarchiveButton inRow document={document} />
    </li>
  );
}
