import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { useFavourites } from "@/integrations/documents/favourites.ts";
import { operatedFleetsQuery } from "@/integrations/fleets/queries.ts";

/** The longest that the menu below Work waits. */
export const railWaitMs = 3000;

/**
 * The favourites for the menu, and whether to show it below Work. That waits
 * once for the favourites, and for the fleets that decide whether Channels is
 * above them, so that nothing moves under the pointer when those arrive. A read
 * may never answer, so it shows after `railWaitMs` in any case.
 */
export function useRailFavourites() {
  const { api } = useServices();
  const { items, waiting } = useFavourites();
  const { isLoading, failureCount } = useQuery(operatedFleetsQuery(api));
  const settled = !waiting && !(isLoading && failureCount === 0);
  const [shown, setShown] = useState(settled);

  if (!shown && settled) setShown(true);

  useEffect(() => {
    const timer = setTimeout(() => {
      setShown(true);
    }, railWaitMs);

    return () => {
      clearTimeout(timer);
    };
  }, []);

  return { items, shown };
}
