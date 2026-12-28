import { EllipsisIcon } from "lucide-react";
import { DropdownMenu } from "radix-ui";

import { menuClass } from "@/components/patterns/classes.ts";
import { Button } from "@/components/ui/button.tsx";

import type { ReactNode } from "react";
import type { DocumentListItem } from "@/integrations/documents/types.ts";

interface RowMenuProps {
  readonly page: Pick<DocumentListItem, "id" | "title">;
  /** Where the menu renders: inside the page's landmarks. */
  readonly container: Element | null;
  readonly onCloseAutoFocus?: (event: Event) => void;
  /** The menu's items. */
  readonly children: ReactNode;
}

/** The button at the end of a document's row, and the menu that it opens. */
export function RowMenu({
  page,
  container,
  onCloseAutoFocus,
  children,
}: RowMenuProps) {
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
          onCloseAutoFocus={onCloseAutoFocus}
        >
          {children}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
