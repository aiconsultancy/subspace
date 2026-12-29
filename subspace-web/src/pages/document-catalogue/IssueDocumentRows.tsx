import { Link } from "@tanstack/react-router";

import { documentCaption } from "@/components/content/index.ts";

import { CatalogueRowContents } from "./CatalogueRowContents.tsx";
import { catalogueListClass, catalogueRowClass } from "./catalogue-classes.ts";

import type { ProjectIssueDocumentSummary } from "@/integrations/documents/types.ts";
import type { DocumentSearch } from "@/lib/document-search.ts";

interface IssueDocumentRowsProps {
  readonly documents: readonly ProjectIssueDocumentSummary[];
  readonly search: DocumentSearch;
}

/** The documents that a project's issues hold, as a flat list. */
export function IssueDocumentRows({
  documents,
  search,
}: IssueDocumentRowsProps) {
  return (
    <ul aria-label="Documents" className={catalogueListClass}>
      {documents.map((item) => (
        <li key={item.id}>
          <Link
            to="/documents/$reference"
            params={{ reference: item.reference }}
            search={{ ...search, revision: item.revision }}
            className={catalogueRowClass}
          >
            <CatalogueRowContents
              title={item.title}
              details={`${item.reference} · ${item.issueReference} · ${documentCaption({ typeName: item.subtype ?? item.type, revision: item.revision })}`}
              archived={item.archived}
            />
          </Link>
        </li>
      ))}
    </ul>
  );
}
