import { cn } from "cn";
import { useState } from "react";

import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from "@/components/ui/sheet.tsx";
import { returnFocus } from "@/lib/return-focus.ts";

import { Icon } from "./Icon.tsx";

import type { ReactNode } from "react";

export interface DrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  /** A small line above the title, such as the project name. */
  readonly caption?: string | undefined;
  /** Screen-reader description; defaults to the caption. */
  readonly description?: string;
  readonly children: ReactNode;
  /** Buttons, right-aligned: "Cancel" then the primary action. */
  readonly footer?: ReactNode;
  /** 420px (default) or 560px; a phone gives it the whole width. */
  readonly size?: "md" | "lg";
  /**
   * Runs as the drawer closes, before focus goes back to the control that
   * opened it. Call `event.preventDefault()` and focus something else to
   * send it elsewhere, such as what replaced the opener.
   */
  readonly onCloseAutoFocus?: ((event: Event) => void) | undefined;
}

/**
 * A side panel for creating and editing: slides in from the right, traps
 * focus, closes with its close button or Escape, and gives focus back to
 * the control that was focused when it opened (drawers open from many
 * places, not only a trigger of their own), or to the page when that has
 * gone.
 *
 * ```tsx
 * <Drawer open={open} onOpenChange={setOpen} caption="Platform API" title="New issue"
 *   footer={<><Button variant="ghost">Cancel</Button><Button>Create issue</Button></>}>
 *   …form…
 * </Drawer>
 * ```
 */
/** The focused element, unless focus is nowhere in particular. */
function focusedElement() {
  const active = document.activeElement;

  return active instanceof HTMLElement && active !== document.body
    ? active
    : null;
}

export function Drawer({
  open,
  onOpenChange,
  title,
  caption,
  description,
  children,
  footer,
  size = "md",
  onCloseAutoFocus,
}: DrawerProps) {
  // A drawer mounted open may focus its first field before its own focus
  // handling starts; the control focused while it renders is the opener.
  const [opener, setOpener] = useState(() => (open ? focusedElement() : null));

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        onOpenAutoFocus={(event) => {
          // Still the opener, unless a field inside has already taken focus.
          const active = focusedElement();
          const content = event.currentTarget;

          if (
            content instanceof Node &&
            active !== null &&
            content.contains(active)
          )
            return;

          setOpener(active);
        }}
        onCloseAutoFocus={(event) => {
          onCloseAutoFocus?.(event);

          const element = opener;

          setOpener(null);

          if (!event.defaultPrevented) returnFocus(event, element);
        }}
        className={cn(
          "w-full gap-0 border-line pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] max-sm:border-l-0 sm:w-[420px] sm:max-w-none sm:rounded-l-[20px]",
          size === "lg" && "sm:w-[min(100vw-48px,560px)]",
        )}
      >
        <header className="flex items-start gap-3 border-b border-line px-4 pt-4 pb-4 sm:px-[22px] sm:pt-[18px]">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5 wrap-anywhere">
            {caption === undefined ? null : (
              <p className="text-[11px] pointer-coarse:text-xs font-semibold tracking-wider wrap-anywhere text-muted-foreground uppercase">
                {caption}
              </p>
            )}
            <SheetTitle className="text-[17px] wrap-anywhere text-strong">
              {title}
            </SheetTitle>
            <SheetDescription className="sr-only">
              {description ?? caption ?? title}
            </SheetDescription>
          </div>
          <SheetClose
            aria-label="Close"
            className="-mt-1 -mr-2 inline-flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
          >
            <Icon name="close" />
          </SheetClose>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 text-[13.5px] sm:px-[22px] sm:py-[18px]">
          {children}
        </div>
        {footer === undefined ? null : (
          <footer className="flex flex-wrap justify-end gap-2.5 border-t border-line px-4 py-3.5 max-sm:*:flex-auto sm:px-[22px]">
            {footer}
          </footer>
        )}
      </SheetContent>
    </Sheet>
  );
}
