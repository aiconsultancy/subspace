import { Icon } from "@/components/patterns/Icon.tsx";

import { UserMenu } from "./UserMenu.tsx";
import { SearchAction } from "./search/SearchAction.tsx";

import type { Ref } from "react";

export interface TopBarProps {
  readonly title: string;
  readonly description: string | null;
  readonly phone: boolean;
  /** Desktop: the rail is expanded. Phone: the drawer is open. */
  readonly menuExpanded: boolean;
  readonly onMenu: () => void;
  readonly menuRef: Ref<HTMLButtonElement>;
  /** Receives the page's actions (see `PageHeader`). */
  readonly actionsRef: Ref<HTMLDivElement>;
  readonly onSignOut: () => void;
}

function menuButtonLabel(phone: boolean, expanded: boolean) {
  if (phone) return expanded ? "Close menu" : "Open menu";

  return expanded ? "Collapse menu" : "Expand menu";
}

/**
 * The bar above every shell page: menu button, title, page actions, account.
 * Where the bar is narrow, the actions take a row of their own below the
 * title, where they can wrap, so they never squeeze the title out, move the
 * account button or push the page wider than the screen. One action takes
 * its own row only in the narrowest bars (`own-row` in `app.css`). The Tab key
 * and screen readers follow the rows as shown, in browsers that support
 * `reading-flow`.
 */
export function TopBar({
  title,
  description,
  phone,
  menuExpanded,
  onMenu,
  menuRef,
  actionsRef,
  onSignOut,
}: TopBarProps) {
  const menuLabel = menuButtonLabel(phone, menuExpanded);

  return (
    <header className="@container sticky top-0 z-20 flex min-h-13 flex-wrap [reading-flow:flex-visual] items-center gap-2 border-b border-line bg-background px-4 py-2 sm:gap-3 sm:px-6">
      <button
        ref={menuRef}
        type="button"
        aria-label={menuLabel}
        aria-controls="app-rail"
        aria-expanded={menuExpanded}
        onClick={onMenu}
        className="-ml-1.5 inline-flex size-9 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/8 hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
      >
        <Icon name="menu" size={20} />
      </button>
      <div className="min-w-0 flex-1">
        <h1 className="truncate text-[15px] font-semibold text-strong sm:text-heading">
          {title}
        </h1>
        {description === null ? null : (
          <p className="mt-0.5 hidden truncate text-[13px] text-muted-foreground min-[720px]:block">
            {description}
          </p>
        )}
      </div>
      <div
        ref={actionsRef}
        className="flex shrink-0 items-center gap-2 whitespace-nowrap own-row:order-last own-row:w-full own-row:flex-wrap"
      />
      <SearchAction />
      <UserMenu onSignOut={onSignOut} />
    </header>
  );
}
