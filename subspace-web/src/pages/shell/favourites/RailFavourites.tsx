import { railHeadingClass } from "@/pages/shell/rail-classes.ts";

import { RailFavourite } from "./RailFavourite.tsx";
import { useFavouriteOrder } from "./use-favourite-order.ts";

import type { Favourite } from "@/integrations/documents/favourites.ts";

interface RailFavouritesProps {
  readonly items: readonly Favourite[];
  readonly collapsed: boolean;
  readonly onNavigate: () => void;
}

/** The documents that the person starred, in their own order. Nothing without any. */
export function RailFavourites({
  items,
  collapsed,
  onNavigate,
}: RailFavouritesProps) {
  const { setSection, announcement, ...order } = useFavouriteOrder(items);

  if (items.length === 0) return null;

  return (
    <div
      ref={setSection}
      onDragOver={order.handleDragOver}
      onDragLeave={order.handleDragLeave}
      onDrop={order.handleDrop}
    >
      <p id="rail-favourites" className={railHeadingClass(collapsed)}>
        Favourites
      </p>
      <ul aria-labelledby="rail-favourites" className="flex flex-col gap-0.5">
        {items.map((favourite, index) => (
          <RailFavourite
            key={favourite.id}
            favourite={favourite}
            collapsed={collapsed}
            order={order}
            index={index}
            count={items.length}
            onNavigate={onNavigate}
          />
        ))}
      </ul>
      <output className="sr-only">{announcement}</output>
    </div>
  );
}
