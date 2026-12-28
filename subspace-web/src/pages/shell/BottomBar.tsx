import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { Dialog } from "radix-ui";

import { useKeyboardOpen } from "@/lib/hooks/use-keyboard-open.ts";

import { BottomBarFace } from "./BottomBarFace.tsx";
import { useBottomBar } from "./use-bottom-bar.ts";

import type { Ref } from "react";

export interface BottomBarProps {
  readonly menuOpen: boolean;
  readonly onMenu: () => void;
  readonly menuRef: Ref<HTMLButtonElement>;
}

const entryClass =
  "relative flex size-full flex-col items-center justify-center gap-0.5 rounded-md text-[12px] text-foreground no-underline hover:bg-foreground/8 hover:no-underline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring short:flex-row short:gap-1";

/**
 * The phone's bar at the bottom of the screen: the pages people go to most,
 * Search and Menu. It has its own room at the end of the page, so it never
 * covers the last row; `--bottom-bar` in `app.css` is its height, so its text
 * does not grow with a browser's larger text, as in a phone's own tab bars. The
 * Tab key reaches it before the page, as it does the menu on a wide screen. It
 * is out of the way while the on-screen keyboard is open, and comes back a
 * moment after, so as not to take the tap that ended the typing.
 */
export function BottomBar({ menuOpen, onMenu, menuRef }: BottomBarProps) {
  const { pages, current, searchable } = useBottomBar();
  const typing = useKeyboardOpen();

  return (
    <nav
      aria-label="Shortcuts"
      className={cn(
        "sticky bottom-0 z-20 order-last mt-auto h-(--bottom-bar) shrink-0 border-t border-line bg-background pb-[env(safe-area-inset-bottom)] [-webkit-text-size-adjust:100%] transition-[visibility] duration-0",
        typing ? "invisible" : "delay-300",
      )}
    >
      <ul className="flex h-full p-1 *:min-w-0 *:flex-1 short:p-0">
        {pages.map(({ id, to, title, count, counted }) => (
          <li key={id}>
            <Link
              to={to}
              search={{}}
              activeOptions={{ exact: true, includeSearch: true }}
              aria-current={current === id ? "page" : undefined}
              className={cn(
                entryClass,
                current === id &&
                  "bg-select font-semibold text-strong hover:bg-select",
              )}
            >
              <BottomBarFace
                icon={id}
                label={title}
                count={count}
                counted={counted}
              />
            </Link>
          </li>
        ))}
        {searchable ? (
          <li>
            <Dialog.Trigger
              aria-label="Search workspace"
              className={entryClass}
            >
              <BottomBarFace icon="search" label="Search" />
            </Dialog.Trigger>
          </li>
        ) : null}
        <li>
          <button
            ref={menuRef}
            type="button"
            aria-label="Open menu"
            aria-controls="app-rail"
            aria-expanded={menuOpen}
            onClick={onMenu}
            className={entryClass}
          >
            <BottomBarFace icon="menu" label="Menu" />
          </button>
        </li>
      </ul>
    </nav>
  );
}
