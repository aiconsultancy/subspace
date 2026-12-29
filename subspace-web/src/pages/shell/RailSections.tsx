import { useLocation } from "@tanstack/react-router";

import { RailBadge } from "./RailBadge.tsx";
import { RailItem } from "./RailItem.tsx";
import { RailFavourites } from "./favourites/RailFavourites.tsx";
import { InitiativeScope } from "./InitiativeScope.tsx";
import { useRailAccess } from "./use-rail-access.ts";
import { useRailFavourites } from "./use-rail-favourites.ts";
import { initiativeDirectoryPage } from "./work-pages.ts";

interface RailSectionsProps {
  readonly collapsed: boolean;
  readonly onNavigate: () => void;
}

/**
 * The menu after Work: Favourites, Your initiatives and, for whoever can open
 * an administration page, Admin.
 */
export function RailSections({ collapsed, onNavigate }: RailSectionsProps) {
  const { identity, adminPages, pending } = useRailAccess();
  const { items, shown } = useRailFavourites();
  const { pathname } = useLocation();
  const [adminPage] = adminPages;

  if (!shown) return null;

  const badge =
    pending && pending.count > 0 ? (
      <RailBadge label="awaiting access">
        {pending.more ? `${pending.count}+` : pending.count}
      </RailBadge>
    ) : undefined;

  return (
    <>
      <RailFavourites
        items={items}
        collapsed={collapsed}
        onNavigate={onNavigate}
      />

      <InitiativeScope collapsed={collapsed} onNavigate={onNavigate} />

      <ul className="mt-1 flex flex-col gap-0.5">
        <RailItem
          collapsed={collapsed}
          onNavigate={onNavigate}
          to={initiativeDirectoryPage.to}
          label={initiativeDirectoryPage.title}
          icon="initiative"
          active={
            pathname === initiativeDirectoryPage.to ||
            pathname.startsWith(`${initiativeDirectoryPage.to}/`)
          }
        />
        {identity.me.kind === "human" && identity.me.isAdmin ? (
          <RailItem
            collapsed={collapsed}
            onNavigate={onNavigate}
            to={initiativeDirectoryPage.to}
            search={{ create: "true" }}
            label="New initiative"
            icon="plus"
            active={false}
          />
        ) : null}
      </ul>

      {adminPage ? (
        <ul className="mt-3 border-t border-line pt-3">
          <RailItem
            collapsed={collapsed}
            onNavigate={onNavigate}
            to={adminPage.to}
            label="Admin"
            icon="access"
            active={adminPages.some(({ to }) => pathname.startsWith(to))}
            badge={badge}
          />
        </ul>
      ) : null}
    </>
  );
}
