import { PageRow } from "./PageRow.tsx";

import type { DocumentListItem } from "@/integrations/documents/types.ts";
import type { PageTreeState } from "./use-page-tree.ts";

interface PageRowsProps {
  readonly tree: PageTreeState;
  readonly pages: readonly DocumentListItem[];
  /** 1 for the pages at the top. */
  readonly level: number;
}

/** Sibling pages in their set order, each with its child pages below it when it is open. */
export function PageRows({ tree, pages, level }: PageRowsProps) {
  return pages.map((page, index) => {
    const children = tree.childrenOf(page.id);

    return (
      <PageRow
        key={page.id}
        tree={tree}
        page={page}
        level={level}
        before={pages[index - 1]}
        after={pages[index + 1]}
      >
        {children.length === 0 ? null : (
          <ul
            aria-label={`Child pages of ${page.title}`}
            className="divide-y divide-line border-t border-line"
          >
            <PageRows tree={tree} pages={children} level={level + 1} />
          </ul>
        )}
      </PageRow>
    );
  });
}
