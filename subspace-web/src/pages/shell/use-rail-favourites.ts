import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { useFavourites } from "@/integrations/documents/favourites.ts";
import { operatedFleetsQuery } from "@/integrations/fleets/queries.ts";

/**
 * The favourites for the menu, and whether to show it below Work. That waits
 * once for the favourites, and for the fleets that decide whether Channels is
 * above them, so that nothing moves under the pointer when those arrive.
 */
export function useRailFavourites() {
  const { api } = useServices();
  const { items, waiting } = useFavourites();
  const { isLoading, failureCount } = useQuery(operatedFleetsQuery(api));
  const settled = !waiting && !(isLoading && failureCount === 0);
  const [shown, setShown] = useState(settled);

  if (!shown && settled) setShown(true);

  return { items, shown };
}
