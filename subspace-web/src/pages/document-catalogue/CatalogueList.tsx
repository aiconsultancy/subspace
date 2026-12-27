import { EmptyState } from "@/components/patterns/EmptyState.tsx";

import { DocumentRows } from "./DocumentRows.tsx";
import { IssueDocumentRows } from "./IssueDocumentRows.tsx";
import { PageTree } from "./PageTree.tsx";

import type { Project } from "@/integrations/projects/types.ts";
import type { DocumentSearch } from "@/lib/document-search.ts";
import type { CataloguePage } from "./use-catalogue-page.ts";

interface CatalogueListProps {
  readonly data: NonNullable<CataloguePage["data"]>;
  /** This is not the first page of the list. */
  readonly paged: boolean;
  readonly project: Project;
  readonly search: DocumentSearch;
}

/** The project's page tree, or the flat list of a search or of its issue documents. */
export function CatalogueList({
  data,
  paged,
  project,
  search,
}: CatalogueListProps) {
  if (data.tab === "tree")
    return (
      <PageTree
        project={project}
        search={search}
        pages={data.items}
        more={{ before: paged, after: data.nextCursor !== null }}
      />
    );

  if (data.items.length === 0)
    return <EmptyState framed heading="No matching documents" />;

  return data.tab === "issue" ? (
    <IssueDocumentRows documents={data.items} search={search} />
  ) : (
    <DocumentRows
      label="Documents"
      project={project}
      documents={data.items}
      search={search}
    />
  );
}
