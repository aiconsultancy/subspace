import { EmptyState } from "@/components/patterns/EmptyState.tsx";

import { PageDialog } from "./PageDialog.tsx";
import { PageRows } from "./PageRows.tsx";
import { catalogueListClass } from "./catalogue-classes.ts";
import { usePageTree } from "./use-page-tree.ts";

import type { DocumentListItem } from "@/integrations/documents/types.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type { DocumentSearch } from "@/lib/document-search.ts";

interface PageTreeProps {
  readonly project: Project;
  readonly search: DocumentSearch;
  /** The pages at the top, one page of that list at a time. */
  readonly pages: readonly DocumentListItem[];
  readonly more: { readonly before: boolean; readonly after: boolean };
}

/** A project's documents as a tree of pages, with a menu to add, move, order and archive them. */
export function PageTree({ project, search, pages, more }: PageTreeProps) {
  const tree = usePageTree(project, search);
  const { setContainer, action, announcement, problem } = tree;

  return (
    <div
      ref={setContainer}
      tabIndex={-1}
      className="flex flex-col gap-2 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
    >
      <output className="sr-only">{announcement}</output>
      {problem === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {problem}
        </p>
      )}
      {pages.length === 0 ? (
        <EmptyState
          framed
          heading={
            more.before ? "No documents on this page" : "No documents yet"
          }
        />
      ) : (
        <ul aria-label="Documents" className={catalogueListClass}>
          <PageRows tree={tree} pages={pages} level={1} more={more} />
        </ul>
      )}
      {action === null ? null : <PageDialog tree={tree} action={action} />}
    </div>
  );
}
