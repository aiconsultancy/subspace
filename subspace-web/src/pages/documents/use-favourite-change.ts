import { toast } from "sonner";

import { useChangeFavourites } from "@/integrations/documents/favourites.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type { FavouriteChange } from "@/integrations/documents/favourites.ts";

const refused: Record<FavouriteChange["action"], string> = {
  add: "was not added to your favourites",
  remove: "was not removed from your favourites",
  move: "was not moved",
};

/** Changes the person's favourites, and says in a toast why one went back. */
export function useFavouriteChange() {
  const { mutate } = useChangeFavourites(({ action, document }, error) => {
    toast.error(
      `“${document.title}” ${refused[action]}. ${writeProblem(toApiError(error), "document")}`,
    );
  });

  return mutate;
}
