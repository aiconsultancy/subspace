import { DropdownMenu } from "radix-ui";
import { useRef } from "react";

import { ActionsMenu } from "@/components/patterns/ActionsMenu.tsx";
import { ActionsMenuItem } from "@/components/patterns/ActionsMenuItem.tsx";
import { maxDocumentLevels } from "@/integrations/documents/types.ts";

import type { DocumentListItem } from "@/integrations/documents/types.ts";
import type { PageAction, PageTreeState } from "./use-page-tree.ts";

export interface PageMenuProps {
  readonly tree: PageTreeState;
  readonly page: DocumentListItem;
  /** Where the page is in the tree, 1 at the top. */
  readonly level: number;
  /** The pages beside it, unless it is the first or the last. */
  readonly before: DocumentListItem | undefined;
  readonly after: DocumentListItem | undefined;
}

/** What the person may do with a page: its row's menu, or nothing. */
export function PageMenu({ tree, page, level, before, after }: PageMenuProps) {
  const { canManage, canSave, container, ordering } = tree;
  const full = level >= maxDocumentLevels;
  // A dialog takes the focus, and gives it back when it closes.
  const asked = useRef(false);

  if (!canSave) return null;

  const ask = (kind: PageAction["kind"]) => {
    asked.current = true;
    tree.handleAsk({ kind, page });
  };

  return (
    <ActionsMenu
      id={page.id}
      label={`Actions for ${page.title}`}
      container={container}
      onCloseAutoFocus={(event) => {
        if (asked.current) event.preventDefault();

        asked.current = false;
      }}
    >
      {canManage ? (
        <ActionsMenuItem
          disabled={full}
          onSelect={() => {
            ask("create");
          }}
        >
          New child page
          {full ? (
            <>
              {" "}
              <span className="ml-auto text-xs">Five levels is the most</span>
            </>
          ) : null}
        </ActionsMenuItem>
      ) : null}
      <ActionsMenuItem
        onSelect={() => {
          ask("move");
        }}
      >
        Move under…
      </ActionsMenuItem>
      <ActionsMenuItem
        disabled={!before || ordering}
        onSelect={() => {
          if (before) void tree.handleOrder(page, "up", before);
        }}
      >
        Move up
      </ActionsMenuItem>
      <ActionsMenuItem
        disabled={!after || ordering}
        onSelect={() => {
          if (after) void tree.handleOrder(page, "down", after);
        }}
      >
        Move down
      </ActionsMenuItem>
      {canManage ? (
        <>
          <DropdownMenu.Separator className="my-1 border-t border-line" />
          <ActionsMenuItem
            onSelect={() => {
              ask("archive");
            }}
          >
            Archive…
          </ActionsMenuItem>
        </>
      ) : null}
    </ActionsMenu>
  );
}
