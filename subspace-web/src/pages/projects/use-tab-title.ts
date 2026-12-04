import { useRouter } from "@tanstack/react-router";
import { useEffect } from "react";

import type { RegisteredRouter } from "@tanstack/react-router";

type RouteId = keyof RegisteredRouter["routesById"];

/**
 * Keeps the tab title in step with what the page shows. A route's `head`
 * reads its title from the route's loader, which reads the query cache;
 * once the page has data whose title differs, the route is reloaded (from
 * the cache, without a request) so `head` runs again.
 */
export function useTabTitle(routeId: RouteId, shown: string, wanted: string) {
  const router = useRouter();

  useEffect(() => {
    if (shown === wanted) return;

    void router.invalidate({ filter: (match) => match.routeId === routeId });
  }, [router, routeId, shown, wanted]);
}
