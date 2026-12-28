import { EllipsisIcon } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { useState } from "react";

import { Button } from "@/components/ui/button.tsx";

import type { ReactNode } from "react";

export interface ActionsMenuProps {
  /** The button's name, such as "Actions for Release plan". */
  readonly label: string;
  /** What the menu is for. Its button is found again by `data-actions-for`. */
  readonly id: string;
  /** Where the menu renders: inside the page's landmarks. */
  readonly container: Element | null;
  /** Its last action has not settled: the menu does not open. */
  readonly busy?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  /** The button has the focus again once the menu closes, unless this prevents it. */
  readonly onCloseAutoFocus?: ((event: Event) => void) | undefined;
  /** `ActionsMenuItem`s, with a label or a line between them if needed. */
  readonly children: ReactNode;
}

/**
 * The "…" button at the end of a row or a card, and the menu of actions
 * that it opens.
 *
 * ```tsx
 * <ActionsMenu id={page.id} label={`Actions for ${page.title}`} …>
 *   <ActionsMenuItem onSelect={archive}>Archive…</ActionsMenuItem>
 * </ActionsMenu>
 * ```
 */
export function ActionsMenu({
  label,
  id,
  container,
  busy = false,
  onOpenChange,
  onCloseAutoFocus,
  children,
}: ActionsMenuProps) {
  const [open, setOpen] = useState(false);

  return (
    <DropdownMenu.Root
      modal={false}
      open={open}
      onOpenChange={(next) => {
        if (next && busy) return;

        setOpen(next);
        onOpenChange?.(next);
      }}
    >
      <DropdownMenu.Trigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={label}
          aria-disabled={busy || undefined}
          data-actions-for={id}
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
          className="z-50 min-w-[8rem] rounded-md border border-line bg-popover p-1 text-[13px] text-popover-foreground shadow-lg"
          onCloseAutoFocus={onCloseAutoFocus}
        >
          {children}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
