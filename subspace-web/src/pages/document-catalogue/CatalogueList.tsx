import { EmptyState } from "@/components/patterns/EmptyState.tsx";

import { DocumentRows } from "./DocumentRows.tsx";
import { IssueDocumentRows } from "./IssueDocumentRows.tsx";
import { PageTree } from "./PageTree.tsx";

import type { Project } from "@/integrations/projects/types.ts";
import type { DocumentSearch } from "@/lib/document-search.ts";
import type { CataloguePage } from "./use-catalogue-page.ts";

interface CatalogueListProps {
  readonly data: NonNullable<CataloguePage["data"]>;
  readonly project: Project;
  readonly search: DocumentSearch;
  readonly onRefresh: () => void;
}

/** The project's page tree, or the flat list of a search or of its issue documents. */
export function CatalogueList({
  data,
  project,
  search,
  onRefresh,
}: CatalogueListProps) {
  if (data.kind === "tree")
    return (
      <PageTree
        project={project}
        search={search}
        pages={data.items}
        more={data.more}
        onRefresh={onRefresh}
      />
    );

  if (data.items.length === 0)
    return <EmptyState framed heading="No matching documents" />;

  return data.kind === "issue" ? (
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
