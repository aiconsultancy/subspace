import { Outlet } from "@tanstack/react-router";
import { cn } from "cn";

import { PageChromeContext } from "@/components/patterns/page-chrome.ts";

import { BottomBar } from "./BottomBar.tsx";
import { MockBanner } from "./MockBanner.tsx";
import { Rail } from "./Rail.tsx";
import { TopBar } from "./TopBar.tsx";
import { usePageChrome } from "./use-page-chrome.ts";
import { useRailLayout } from "./use-rail-layout.ts";
import { useSignOut } from "./use-sign-out.ts";

/**
 * The page scrolls under the top bar, which stays in place. What a person
 * tabs to, or a link leads to, stops below it. A wide bar has one row, about
 * 60px. A narrower one can have two rows and a description, or three rows:
 * up to 120px.
 */
const belowTopBar = "**:scroll-mt-24 max-lg:**:scroll-mt-36";

const padded = `px-4 pt-4 pb-8 sm:px-6 ${belowTopBar}`;

const widths = {
  wide: `max-w-(--page-wide) ${padded}`,
  narrow: `max-w-(--page-narrow) ${padded}`,
  full: padded,
  fill: "flex min-h-0 flex-1 flex-col",
} as const;

/**
 * The signed-in layout: skip link, rail, then the top bar and the page.
 * Pages set the top bar through `PageHeader`. On phones the rail is a
 * drawer, open only on the page where it was opened, and a bar at the
 * bottom of the screen opens it.
 */
export function AppShell() {
  const signOut = useSignOut();
  const { chrome, context, setActionsSlot, setTabsSlot } = usePageChrome();

  const {
    phone,
    collapsed,
    open,
    menuExpanded,
    close,
    onMenu,
    onNavigate,
    mainRef,
    menuRef,
    closeRef,
  } = useRailLayout();

  const width = chrome?.width ?? "wide";

  const onSignOut = () => {
    void signOut();
  };

  return (
    <PageChromeContext value={context}>
      <div className="grid min-h-dvh grid-cols-1 bg-background text-foreground min-[641px]:grid-cols-[auto_minmax(0,1fr)]">
        <a
          href="#main"
          onClick={(event) => {
            event.preventDefault();
            mainRef.current?.focus();
          }}
          className="sr-only rounded-md bg-primary px-3 py-2 font-semibold text-primary-foreground focus:not-sr-only focus:fixed focus:top-2 focus:left-[calc(8px+env(safe-area-inset-left))] focus:z-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
        >
          Skip to content
        </a>
        <Rail
          collapsed={collapsed}
          phone={phone}
          open={open}
          onClose={close}
          onNavigate={onNavigate}
          closeRef={closeRef}
        />
        {open ? (
          <div
            aria-hidden="true"
            onClick={close}
            className="fixed inset-0 z-30 bg-overlay"
          />
        ) : null}
        <div
          className={cn(
            "flex min-w-0 flex-col",
            !phone && "pb-[env(safe-area-inset-bottom)]",
            width === "fill" && "h-dvh",
          )}
          inert={open}
        >
          {phone ? (
            <BottomBar menuOpen={open} onMenu={onMenu} menuRef={menuRef} />
          ) : null}
          {import.meta.env.MOCK_API ? <MockBanner /> : null}
          <TopBar
            title={chrome?.title ?? ""}
            description={chrome?.description ?? null}
            phone={phone}
            menuExpanded={menuExpanded}
            onMenu={onMenu}
            menuRef={menuRef}
            actionsRef={setActionsSlot}
            onSignOut={onSignOut}
          />
          <div
            ref={setTabsSlot}
            className={`border-b border-line px-4 py-2 empty:hidden sm:px-6 ${belowTopBar}`}
          />
          <main
            id="main"
            ref={mainRef}
            tabIndex={-1}
            className={cn("mx-auto w-full outline-none", widths[width])}
          >
            <Outlet />
          </main>
        </div>
      </div>
    </PageChromeContext>
  );
}
