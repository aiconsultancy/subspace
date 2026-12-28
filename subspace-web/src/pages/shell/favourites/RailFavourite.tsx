import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { ActionsMenu } from "@/components/patterns/ActionsMenu.tsx";
import { ActionsMenuItem } from "@/components/patterns/ActionsMenuItem.tsx";
import { Icon } from "@/components/patterns/Icon.tsx";
import {
  pageAddress,
  useDocumentHome,
} from "@/pages/documents/use-document-home.ts";
import { railLinkClass } from "@/pages/shell/rail-classes.ts";

import type { Favourite } from "@/integrations/documents/favourites.ts";
import type { useFavouriteOrder } from "./use-favourite-order.ts";

interface RailFavouriteProps {
  readonly favourite: Favourite;
  readonly collapsed: boolean;
  readonly order: Omit<
    ReturnType<typeof useFavouriteOrder>,
    "announcement" | "setSection"
  >;
  /** Its place, from 0, among `count` favourites. */
  readonly index: number;
  readonly count: number;
  readonly onNavigate: () => void;
}

/** One favourite: opens its document, and can be moved when it is not the only one. */
export function RailFavourite({
  favourite,
  collapsed,
  order,
  index,
  count,
  onNavigate,
}: RailFavouriteProps) {
  const { id, title, archivedAt } = favourite;
  const { project } = useDocumentHome(favourite.home);
  const movable = count > 1 && !collapsed;

  return (
    <li>
      <div
        draggable={movable}
        className={cn(
          "group relative flex items-center",
          order.dragged === id && "opacity-55",
          // Where a dragged row would go.
          "before:absolute before:inset-x-2 before:-top-0.5 before:h-0.5 before:rounded-full after:absolute after:inset-x-2 after:-bottom-0.5 after:h-0.5 after:rounded-full",
          order.gap === index && "before:bg-primary",
          order.gap === count && index === count - 1 && "after:bg-primary",
        )}
        onDragStart={(event) => {
          order.handleDragStart(event, favourite);
        }}
        onDragEnd={order.handleDragEnd}
      >
        <Link
          to={pageAddress(id, project, undefined)}
          draggable={false}
          title={collapsed ? title : undefined}
          onClick={onNavigate}
          className={cn(
            railLinkClass,
            "min-h-8 min-w-0 flex-1 py-1.5 leading-tight aria-[current=page]:font-semibold aria-[current=page]:text-strong",
            collapsed && "justify-center",
          )}
        >
          <Icon name="documents" className="shrink-0" />
          <span
            className={cn(
              "min-w-0 flex-1 wrap-anywhere",
              collapsed && "sr-only",
            )}
          >
            {title}
            {archivedAt === null ? null : (
              <>
                {" "}
                <span className="block text-xs font-normal text-muted-foreground">
                  Archived
                </span>
              </>
            )}
          </span>
        </Link>
        {movable ? (
          <div className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 has-[[data-state=open]]:opacity-100 pointer-coarse:opacity-100">
            <ActionsMenu
              id={id}
              label={`Actions for ${title}`}
              container={order.section}
            >
              <ActionsMenuItem
                disabled={index === 0}
                onSelect={() => {
                  order.handleMove(favourite, "up");
                }}
              >
                Move up
              </ActionsMenuItem>
              <ActionsMenuItem
                disabled={index === count - 1}
                onSelect={() => {
                  order.handleMove(favourite, "down");
                }}
              >
                Move down
              </ActionsMenuItem>
            </ActionsMenu>
          </div>
        ) : null}
      </div>
    </li>
  );
}
