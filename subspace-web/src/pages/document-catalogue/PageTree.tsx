import { EmptyState } from "@/components/patterns/EmptyState.tsx";

import { PageDialog } from "./PageDialog.tsx";
import { PageRows } from "./PageRows.tsx";
import { catalogueListClass } from "./catalogue-classes.ts";
import { usePageTree } from "./use-page-tree.ts";

import type { PageTreeOptions } from "./use-page-tree.ts";

interface PageTreeProps extends PageTreeOptions {
  /** The project has more pages than were read. */
  readonly more: boolean;
}

/** A project's documents as a tree of pages, with a menu to add, move, order and archive them. */
export function PageTree({ more, ...options }: PageTreeProps) {
  const tree = usePageTree(options);
  const { setContainer, action, announcement, problem } = tree;
  const top = tree.childrenOf(null);

  return (
    <div
      ref={setContainer}
      tabIndex={-1}
      className="flex flex-col gap-2 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
    >
      <output className="sr-only">{announcement}</output>
      {problem === null ? null : (
        <p role="alert" className="text-sm wrap-anywhere text-destructive">
          {problem}
        </p>
      )}
      {top.length === 0 ? (
        <EmptyState framed heading="No documents yet" />
      ) : (
        <ul aria-label="Documents" className={catalogueListClass}>
          <PageRows tree={tree} pages={top} level={1} />
        </ul>
      )}
      {more ? (
        <p className="text-sm text-muted-foreground">
          Only the first 2,000 pages are shown.
        </p>
      ) : null}
      {action === null ? null : <PageDialog tree={tree} action={action} />}
    </div>
  );
}
