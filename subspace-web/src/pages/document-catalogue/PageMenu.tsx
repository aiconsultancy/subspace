import { EllipsisIcon } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { Fragment, useRef } from "react";

import { menuClass, menuItemClass } from "@/components/patterns/classes.ts";
import { Button } from "@/components/ui/button.tsx";
import { maxDocumentLevels } from "@/integrations/documents/tree.ts";

import type { OrderDirection } from "@/integrations/documents/tree.ts";
import type { DocumentListItem } from "@/integrations/documents/types.ts";
import type { PageAction, PageTreeState } from "./use-page-tree.ts";

export interface PageMenuProps {
  readonly tree: PageTreeState;
  readonly page: DocumentListItem;
  /** Where the page is in the tree, 1 at the top. */
  readonly level: number;
  /** Nothing is before it, or after it, among its siblings. */
  readonly first: boolean;
  readonly last: boolean;
}

interface MenuItem {
  readonly action: PageAction["kind"] | OrderDirection;
  readonly label: string;
  readonly disabled?: boolean;
  /** Why it is disabled. */
  readonly note?: string;
}

/** What the person may do with a page: its row's menu, or nothing. */
export function PageMenu({ tree, page, level, first, last }: PageMenuProps) {
  const { canManage, canSave, container, ordering } = tree;
  // A dialog takes the focus, and gives it back when it closes.
  const asked = useRef(false);

  if (!canSave) return null;

  const place: readonly MenuItem[] = [
    { action: "move", label: "Move under…" },
    { action: "up", label: "Move up", disabled: first || ordering },
    { action: "down", label: "Move down", disabled: last || ordering },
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
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`Actions for ${page.title}`}
          data-page={page.id}
          className="relative z-10 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring pointer-coarse:size-10"
        >
          <EllipsisIcon aria-hidden="true" />
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal container={container}>
        <DropdownMenu.Content
          align="end"
          sideOffset={4}
          collisionPadding={8}
          className={menuClass}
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
                    void tree.handleOrder(page, action);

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
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
