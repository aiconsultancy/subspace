import { DropdownMenu } from "radix-ui";
import { Fragment, useRef } from "react";

import { menuItemClass } from "@/components/patterns/classes.ts";
import { maxDocumentLevels } from "@/integrations/documents/types.ts";

import { RowMenu } from "./RowMenu.tsx";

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

interface MenuItem {
  readonly action: PageAction["kind"] | "up" | "down";
  readonly label: string;
  readonly disabled?: boolean;
  /** Why it is disabled. */
  readonly note?: string;
}

/** What the person may do with a page: its row's menu, or nothing. */
export function PageMenu({ tree, page, level, before, after }: PageMenuProps) {
  const { canManage, canSave, container, ordering } = tree;
  // A dialog takes the focus, and gives it back when it closes.
  const asked = useRef(false);

  if (!canSave) return null;

  const place: readonly MenuItem[] = [
    { action: "move", label: "Move under…" },
    { action: "up", label: "Move up", disabled: !before || ordering },
    { action: "down", label: "Move down", disabled: !after || ordering },
  ];

  const create: MenuItem = {
    action: "create",
    label: "New child page",
    ...(level >= maxDocumentLevels && {
      disabled: true,
      note: "Five levels is the most",
    }),
  };

  const items = canManage
    ? [create, ...place, { action: "archive", label: "Archive…" } as const]
    : place;

  return (
    <RowMenu
      page={page}
      container={container}
      onCloseAutoFocus={(event) => {
        if (asked.current) event.preventDefault();

        asked.current = false;
      }}
    >
      {items.map(({ action, label, disabled = false, note }) => (
        <Fragment key={action}>
          {action === "archive" ? (
            <DropdownMenu.Separator className="my-1 border-t border-line" />
          ) : null}
          <DropdownMenu.Item
            disabled={disabled}
            onSelect={() => {
              if (action === "up" || action === "down") {
                const neighbour = action === "up" ? before : after;

                if (neighbour) void tree.handleOrder(page, action, neighbour);

                return;
              }

              asked.current = true;
              tree.handleAsk({ kind: action, page });
            }}
            className={`${menuItemClass} justify-between data-[disabled]:text-muted-foreground`}
          >
            {label}
            {note === undefined ? null : (
              <>
                {" "}
                <span className="text-xs">{note}</span>
              </>
            )}
          </DropdownMenu.Item>
        </Fragment>
      ))}
    </RowMenu>
  );
}
