import { useLocation } from "@tanstack/react-router";
import { cn } from "cn";
import { Suspense, lazy } from "react";

import { RailBadge } from "./RailBadge.tsx";
import { RailBrand } from "./RailBrand.tsx";
import { RailItem } from "./RailItem.tsx";
import { activeRailItem } from "./rail-active.ts";
import { useRailAccess } from "./use-rail-access.ts";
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

function headingClass(collapsed: boolean) {
  return collapsed
    ? "mx-2 my-3 h-px shrink-0 overflow-hidden bg-line text-transparent"
    : "mx-2 mt-3.5 mb-1 text-xs font-semibold tracking-[.04em] text-muted-foreground uppercase";
}

/**
 * The left rail: brand, Work, Your initiatives and, for whoever can open an
 * administration page, Admin. On phones it is a drawer.
 */
export function Rail({
  collapsed: collapsedSetting,
  phone,
  open,
  onClose,
  onNavigate,
  closeRef,
}: RailProps) {
  const { identity, adminPages, pending } = useRailAccess();
  const location = useLocation();
  const active = activeRailItem(location.pathname, location.search);
  const collapsed = collapsedSetting && !phone;
  const [adminPage] = adminPages;
  const project = location.search["project"];

  const projectScope =
    (active === "issues" || active === "trackers") &&
    typeof project === "string"
      ? { project }
      : undefined;

  const badge =
    pending && pending.count > 0 ? (
      <RailBadge label="awaiting access">
        {pending.more ? `${pending.count}+` : pending.count}
      </RailBadge>
    ) : undefined;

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

      <p id="rail-work" className={headingClass(collapsed)}>
        Work
      </p>
      <ul aria-labelledby="rail-work" className="flex flex-col gap-0.5">
        {workPages(identity.me).map(({ id, to, title }) => {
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

      {identity.initiatives.length > 0 ? (
        <>
          <p id="rail-initiatives" className={headingClass(collapsed)}>
            Your initiatives
          </p>
          <ul
            aria-labelledby="rail-initiatives"
            className="flex flex-col gap-0.5"
          >
            {identity.initiatives.map((initiative) => (
              <RailItem
                collapsed={collapsed}
                onNavigate={onNavigate}
                key={initiative.id}
                to="/projects"
                search={{ initiative: initiative.id }}
                label={initiative.name}
                icon="initiative"
                active={active === `initiative:${initiative.id}`}
              />
            ))}
          </ul>
        </>
      ) : null}

      {adminPage ? (
        <ul className="mt-3 border-t border-line pt-3">
          <RailItem
            collapsed={collapsed}
            onNavigate={onNavigate}
            to={adminPage.to}
            label="Admin"
            icon="access"
            active={adminPages.some(({ to }) =>
              location.pathname.startsWith(to),
            )}
            badge={badge}
          />
        </ul>
      ) : null}
    </nav>
  );
}
