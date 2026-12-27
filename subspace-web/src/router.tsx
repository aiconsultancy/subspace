import { createRouter, lazyRouteComponent } from "@tanstack/react-router";

import { routeTree } from "./routeTree.gen.ts";

import type { RouterHistory } from "@tanstack/react-router";
import type { Services } from "@/app/services.ts";

interface AppRouterOptions {
  readonly services: Services;
  readonly history?: RouterHistory;
}

/** Builds the app router. Tests pass a memory history. */
export function createAppRouter({ services, history }: AppRouterOptions) {
  const options = {
    routeTree,
    basepath: import.meta.env.BASE_URL,
    context: { queryClient: services.queryClient, services },
    defaultPreload: "intent",
    defaultPreloadStaleTime: 0,
    // Loaded on first use, to keep the entry bundle small.
    defaultErrorComponent: lazyRouteComponent(
      async () => import("@/pages/problem/RouteErrorPage.tsx"),
      "RouteErrorPage",
    ),
    scrollRestoration: true,
  } as const;

  if (history) return createRouter({ ...options, history });

  return createRouter(options);
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
