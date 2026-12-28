import { useLocation } from "@tanstack/react-router";
import { cn } from "cn";
import { Suspense, lazy } from "react";

import { useIdentity } from "@/integrations/identity/queries.ts";

import { RailBrand } from "./RailBrand.tsx";
import { RailItem } from "./RailItem.tsx";
import { activeRailItem } from "./rail-active.ts";
import { railHeadingClass } from "./rail-classes.ts";
import { workPages } from "./work-pages.ts";

import type { Ref } from "react";

/** The items with a count load together, so that the menu moves only once. */
const countedItems = async () =>
  Promise.all([
    import("./InboxRailItem.tsx"),
    import("./ChannelsRailItem.tsx"),
  ]);

const InboxRailItem = lazy(async () => {
  const [{ InboxRailItem: Item }] = await countedItems();

  return { default: Item };
});

const ChannelsRailItem = lazy(async () => {
  const [, { ChannelsRailItem: Item }] = await countedItems();

  return { default: Item };
});

/** What follows Work. It comes as one and after the items above it, for the same reason. */
const RailSections = lazy(async () => {
  const [module] = await Promise.all([
    import("./RailSections.tsx"),
    countedItems(),
  ]);

  return { default: module.RailSections };
});

export interface RailProps {
  /** Desktop: icons only. Ignored on phones. */
  readonly collapsed: boolean;
  /** Phone layout: the rail is an off-canvas drawer. */
  readonly phone: boolean;
  /** Phone layout: the drawer is open. */
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onNavigate: () => void;
  readonly closeRef: Ref<HTMLButtonElement>;
}

/** The left rail: brand, Work and `RailSections`. On phones it is a drawer. */
export function Rail({
  collapsed: collapsedSetting,
  phone,
  open,
  onClose,
  onNavigate,
  closeRef,
}: RailProps) {
  const { me } = useIdentity();
  const location = useLocation();
  const active = activeRailItem(location.pathname, location.search);
  const collapsed = collapsedSetting && !phone;
  const project = location.search["project"];

  const projectScope =
    (active === "issues" || active === "trackers") &&
    typeof project === "string"
      ? { project }
      : undefined;

  return (
    <nav
      id="app-rail"
      aria-label="Main menu"
      inert={phone && !open}
      className={cn(
        "flex flex-col gap-0.5 overflow-y-auto border-r border-line bg-sidebar px-2 py-2.5 pb-[max(10px,env(safe-area-inset-bottom))] text-sidebar-foreground",
        phone
          ? "fixed inset-y-0 left-0 z-40 w-[min(300px,86vw)] pt-[max(10px,env(safe-area-inset-top))] shadow-2xl transition-transform duration-250"
          : "sticky top-0 h-dvh transition-[width] duration-250",
        phone && !open && "invisible -translate-x-full shadow-none",
        !phone && (collapsed ? "w-14" : "w-60"),
      )}
    >
      <RailBrand
        collapsed={collapsed}
        phone={phone}
        closeRef={closeRef}
        onNavigate={onNavigate}
        onClose={onClose}
      />

      <p id="rail-work" className={railHeadingClass(collapsed)}>
        Work
      </p>
      <ul aria-labelledby="rail-work" className="flex flex-col gap-0.5">
        {workPages(me).map(({ id, to, title }) => {
          // The logo links to it.
          if (id === "needsYou") return null;

          if (id === "inbox" || id === "channels") {
            const Item = id === "inbox" ? InboxRailItem : ChannelsRailItem;

            return (
              <Suspense key={id} fallback={null}>
                <Item
                  collapsed={collapsed}
                  active={active === id}
                  onNavigate={onNavigate}
                  to={to}
                  title={title}
                />
              </Suspense>
            );
          }

          return (
            <RailItem
              key={id}
              collapsed={collapsed}
              onNavigate={onNavigate}
              to={to}
              search={
                id === "issues" || id === "trackers" ? projectScope : undefined
              }
              label={title}
              icon={id}
              active={active === id}
            />
          );
        })}
      </ul>

      <Suspense fallback={null}>
        <RailSections
          collapsed={collapsed}
          active={active}
          onNavigate={onNavigate}
        />
      </Suspense>
    </nav>
  );
}
