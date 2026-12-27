import { ChildRows } from "./ChildRows.tsx";
import { PageRow } from "./PageRow.tsx";
import { indentOf } from "./page-indent.ts";

import type { DocumentListItem } from "@/integrations/documents/types.ts";
import type { PageTreeState } from "./use-page-tree.ts";

interface PageRowsProps {
  readonly tree: PageTreeState;
  readonly pages: readonly DocumentListItem[];
  /** 1 for the pages at the top. */
  readonly level: number;
  /** The list goes on before or after these rows, on another page of it. */
  readonly more?: { readonly before: boolean; readonly after: boolean };
}

/** Sibling pages in their set order, each with its child pages below it when it is open. */
export function PageRows({ tree, pages, level, more }: PageRowsProps) {
  return pages.map((page, index) => (
    <PageRow
      key={page.id}
      tree={tree}
      page={page}
      level={level}
      first={index === 0 && more?.before !== true}
      last={index === pages.length - 1 && more?.after !== true}
    >
      <ChildRows
        projectKey={tree.project.key}
        parent={page}
        noteClass={indentOf(level + 1)}
      >
        {(children) => (
          <PageRows tree={tree} pages={children} level={level + 1} />
        )}
      </ChildRows>
    </PageRow>
  ));
}
