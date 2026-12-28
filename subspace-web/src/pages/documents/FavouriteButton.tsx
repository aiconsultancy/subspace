import { cn } from "cn";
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
      className={cn(
        "relative z-10 size-7 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring pointer-coarse:size-10",
        favourite === true
          ? "text-warning hover:text-warning"
          : "text-muted-foreground hover:text-foreground",
      )}
      onClick={() => {
        change({ document, action: favourite === true ? "remove" : "add" });
      }}
    >
      <StarIcon
        aria-hidden="true"
        fill={favourite === true ? "currentColor" : "none"}
      />
    </Button>
  );
}
