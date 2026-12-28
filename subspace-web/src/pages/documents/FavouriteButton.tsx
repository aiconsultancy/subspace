import { StarIcon } from "lucide-react";

import { Button } from "@/components/ui/button.tsx";
import { useIsFavourite } from "@/integrations/documents/favourites.ts";

import { useFavouriteChange } from "./use-favourite-change.ts";

import type { Favourite } from "@/integrations/documents/favourites.ts";

/** The star that keeps a document in the person's menu. Only they see it. */
export function FavouriteButton({
  document,
}: {
  readonly document: Favourite;
}) {
  const favourite = useIsFavourite(document.id);
  const change = useFavouriteChange();

  return (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={`Favourite ${document.title}`}
      aria-pressed={favourite === true}
      disabled={favourite === undefined}
      className="relative z-10 size-7 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring aria-pressed:text-warning pointer-coarse:size-10 aria-pressed:[&_svg]:fill-current"
      onClick={() => {
        change({ document, action: favourite === true ? "remove" : "add" });
      }}
    >
      <StarIcon aria-hidden="true" />
    </Button>
  );
}
