import { useLocation } from "@tanstack/react-router";
import { useState } from "react";

import { useFavourites } from "@/integrations/documents/favourites.ts";

import { RailBadge } from "./RailBadge.tsx";
import { RailItem } from "./RailItem.tsx";
import { RailFavourites } from "./favourites/RailFavourites.tsx";
import { railHeadingClass } from "./rail-classes.ts";
import { useRailAccess } from "./use-rail-access.ts";

interface RailSectionsProps {
  readonly collapsed: boolean;
  /** The current item (see `activeRailItem`). */
  readonly active: string | null;
  readonly onNavigate: () => void;
}

/**
 * The menu after Work: Favourites, Your initiatives and, for whoever can open
 * an administration page, Admin. They wait for the favourites once, so that
 * nothing moves under the pointer when those arrive.
 */
export function RailSections({
  collapsed,
  active,
  onNavigate,
}: RailSectionsProps) {
  const { identity, adminPages, pending } = useRailAccess();
  const { items, waiting } = useFavourites();
  const { pathname } = useLocation();
  const [shown, setShown] = useState(!waiting);
  const [adminPage] = adminPages;

  if (!shown && !waiting) setShown(true);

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

      {identity.initiatives.length > 0 ? (
        <>
          <p id="rail-initiatives" className={railHeadingClass(collapsed)}>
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
            active={adminPages.some(({ to }) => pathname.startsWith(to))}
            badge={badge}
          />
        </ul>
      ) : null}
    </>
  );
}
