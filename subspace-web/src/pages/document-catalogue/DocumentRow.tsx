import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { documentCaption } from "@/components/content/index.ts";
import { useDocumentHome } from "@/pages/documents/use-document-home.ts";

import { CatalogueRowContents } from "./CatalogueRowContents.tsx";
import { catalogueRowClass } from "./catalogue-classes.ts";

import type { ReactNode } from "react";
import type { ProjectDocumentSummary } from "@/integrations/documents/types.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type { DocumentSearch } from "@/lib/document-search.ts";

interface DocumentRowProps {
  readonly project: Project;
  readonly document: ProjectDocumentSummary;
  readonly search: DocumentSearch;
  /** The document's menu, at the end of the row. */
  readonly children?: ReactNode;
}

/** A document that opens in the project; one with another home names it. */
export function DocumentRow({
  project,
  document,
  search,
  children,
}: DocumentRowProps) {
  const { id, title, home, documentType, revisionNumber } = document;
  const { label } = useDocumentHome(home);
  const elsewhere = home !== null && home.id !== project.id;

  const caption = documentCaption({
    typeName: documentType?.name ?? null,
    revision: revisionNumber,
  });

  return (
    <li
      className={cn(
        "flex items-center hover:bg-pane",
        children !== undefined && "pr-1.5",
      )}
    >
      <Link
        to="/projects/$projectKey/documents/$documentId"
        params={{ projectKey: project.key, documentId: id }}
        search={{ ...search, revision: revisionNumber }}
        className={cn(catalogueRowClass, "min-w-0 flex-1")}
      >
        <CatalogueRowContents
          title={title}
          details={elsewhere ? `${caption} · ${label}` : caption}
          archived={document.archivedAt !== null}
        />
      </Link>
      {children}
    </li>
  );
}
